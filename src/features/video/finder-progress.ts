import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { StepDevice, View } from '../../devices/types.js';
import { checkVisualTarget, screenAvailable } from '../../execution/guards.js';
import { observationImage, sameVerifiedVisualWindow, screenshotSize } from '../../perception/capture.js';

export function finderPlayer(view: View) {
  return !!view.visualFallback && view.visualEditorInactive === true && !view.visualMotion && view.rotation === 0 &&
    view.width < view.height && !view.controls.length;
}

// In the paused Channels search player the thin rail is replaced by a
// bright slider with a circular white thumb just above the black toolbar.
// Never infer a swipe from a clock, a caption or a single bright pixel.
export async function pausedSlider(png: Buffer) {
  const { data, info: { width: w, height: h } } = await sharp(png, { limitInputPixels: 32000000 })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  if (w < 360 || h < w * 1.45) return;
  const at = (x: number, y: number) => data[y * w + x];
  const r = Math.max(3, Math.round(w * .01));
  const hits = [];
  for (let y = Math.floor(h * .78); y < h * .94; y++) {
    const row = data.subarray(y * w, (y + 1) * w);
    let white = 0;
    for (let x = 0; x < w; x++) if (row[x] > 248) white++;
    if (white < r || white > r * 3) continue;
    let x = row.indexOf(255);
    if (x < w * .052 || x > w * .94) continue;
    x += Math.floor(white / 2);
    if (at(x, y - r + 2) < 240 || at(x, y + r - 2) < 240) continue;
    let passed = 0, total = 0;
    for (let i = Math.round(w * .055); i < w * .945; i += r) {
      if (Math.abs(i - x) < 2 * r) continue;
      const a = at(i, y), b = at(i, y - r), c = at(i, y + r);
      total++;
      if (i < x ? a > 190 && a - Math.min(b, c) > 42 : a < 186 && a > Math.min(b, c) + 6) passed++;
    }
    if (passed > total * .83) hits.push({ x, y });
  }
  if (!hits.length || hits.at(-1)!.y - hits[0].y > r) return;
  const p = hits[Math.floor(hits.length / 2)];
  return { x: p.x / (w - 1), y: p.y / (h - 1) };
}

export async function restartPausedFinder(device: StepDevice, view: View, signal: AbortSignal) {
  if (view.app !== 'com.tencent.mm' || !/Finder(?:ShareFeedRel|Feed|Timeline).*UI/i.test(view.window) ||
      !finderPlayer(view)) return false;
  const a = await pausedSlider(await observationImage(device, view));
  if (!a) return false;
  const fresh = await device.snapshot();
  screenAvailable(fresh);
  if (!finderPlayer(fresh) || !sameVerifiedVisualWindow(view, fresh)) throw Error('STALE_OBSERVATION');
  const b = await pausedSlider(await observationImage(device, fresh));
  if (!b || Math.abs(a.x - b.x) > .006 || Math.abs(a.y - b.y) > .003) throw Error('RECORDING_VIDEO_START_UNVERIFIED');
  const step = { kind: 'swipe' as const, from: b, to: { x: .012, y: b.y }, duration: 700 };
  checkVisualTarget(fresh, step);
  signal.throwIfAborted();
  await device.perform(step, fresh, undefined, signal);
  return true;
}

// Identify a thin, nearly full-width progress rail by contrast against the
// pixels above and below it. A translucent rail over playing content has no
// fixed RGB value. Estimate the fraction of white blended into each column.
function progressRail(data: Buffer, width: number, height: number) {
  const pad = Math.max(4, Math.round(width * .007));
  const light = (x: number, y: number) => {
    const i = 3 * (width * y + x);
    return (data[i] + 2 * data[i + 1] + data[i + 2]) / 4;
  };
  const contrast = (x: number, y: number) => {
    // A rail can sit at the boundary of the video and a black toolbar.
    // A bright step on just one side is a content edge, not a thin rail.
    const bg = Math.max(light(x, y - pad), light(x, y + pad));
    return (light(x, y) - bg) / Math.max(40, 255 - bg);
  };
  const level = (x: number, y: number) => {
    const c = contrast(x, y);
    return c > .23 && c < .58 ? 1 : c > .055 && c < .16 ? -1 : 0;
  };
  const rows: number[] = [];
  for (let y = Math.floor(width * .12); y < height - pad; y++) {
    if (level(Math.floor(width * .015), y) && level(Math.floor(width * .985), y)) continue;
    let hits = 0;
    for (let i = 1; i <= 19; i++) if (level(Math.floor(i * width / 20), y)) hits++;
    if (hits >= 14) rows.push(y);
  }
  const bands: number[][] = [];
  for (const row of rows) {
    const band = bands.at(-1);
    if (band && row === band.at(-1)! + 1) band.push(row);
    else bands.push([row]);
  }
  const candidates = bands.filter(b => b.length >= 2 && b.length <= pad)
    .map(b => measure(Math.round((b[0] + b.at(-1)!) / 2))).filter(b => b !== undefined);
  if (candidates.length === 1) return candidates[0];

  function measure(y: number) {
    // Skip noise in the margins and require both end caps. The played
    // portion is a contiguous prefix even if some columns are occluded.
    const margin = (right: boolean) => {
      let run = 0;
      for (let d = Math.floor(width * .015); d < width * .1; d++) {
        const x = right ? width - d - 1 : d;
        if (!level(x, y)) run = 0;
        else if (++run === pad) return d - run + 1;
      }
    };
    const left = margin(false), end = margin(true);
    if (left === undefined || end === undefined || left < width * .02 || Math.abs(end - left) > pad) return;
    const right = width - end;
    // Choose the split minimizing bright pixels after it and dim pixels
    // before it. Reject a textured row with no convincing two-tone fit.
    let score = 0, peak = 0, played = left, dim = 0;
    for (let x = left; x < right; x++) {
      const v = level(x, y);
      if (v < 0) dim++;
      score += v;
      if (score > peak) { peak = score; played = x + 1; }
    }
    if (dim + peak < (right - left) * .76) return;
    return { left, right, y, played };
  }
}

export async function finderTrack(png: Buffer, view: View) {
  const { width, height } = screenshotSize(png, view);
  if (width < 360 || height < width * 1.4 || width * height > 32000000) return;
  const top = Math.floor(height * .53);
  const bottom = Math.floor(height * .94);
  const data = await sharp(png, { limitInputPixels: 32000000 })
    .extract({ left: 0, top, width, height: bottom - top }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const rail = progressRail(data, width, bottom - top);
  if (!rail) return;
  const { y, left, right, played } = rail;
  // Match the stationary caption immediately above the track. No caption
  // text or screenshot is persisted or sent to a model.
  const mask = await sharp(data, { raw: { width, height: bottom - top, channels: 3 } })
    .extract({ left, top: y - Math.floor(width * .112), width: right - left, height: Math.floor(width * .09) })
    .greyscale().threshold(145).raw().toBuffer({ resolveWithObject: true });
  const caption = await sharp(mask.data, { raw: mask.info }).resize(128, 16, { fit: 'fill' })
    .greyscale().threshold(65).raw().toBuffer();
  const ink = caption.filter(n => n > 0).length;
  if (ink < 12 || ink > caption.length * .65) return;
  return {
    key: createHash('sha256').update(caption).digest('hex'), caption, ink,
    observedAt: performance.now(),
    y: (top + y) / (height - 1), left: left / (width - 1), right: right / (width - 1),
    x: played / (width - 1), percent: 100 * (played - left) / (right - left),
  };
}

export type FinderTrack = NonNullable<Awaited<ReturnType<typeof finderTrack>>>;

export function sameTrack(a: FinderTrack, b: FinderTrack) {
  if (Math.abs(a.y - b.y) >= .002 || Math.abs(a.left - b.left) >= .002 || Math.abs(a.right - b.right) >= .002)
    return false;
  // Translucent caption edges pick up the underlying video. Scale the
  // difference budget by actual text coverage, excluding the blank region.
  if (a.key === b.key) return true;
  const budget = Math.floor(Math.min(a.ink, b.ink) * .12);
  let different = 0;
  for (let i = 0; i < a.caption.length; i++)
    if (a.caption[i] !== b.caption[i] && ++different > budget) return false;
  return true;
}

// The generic visual swipe guard rightly rejects a moving full-screen image.
// Here the target is the measured rail itself. Re-prove its geometry and the
// caption on an independent protected frame immediately before dispatch.
export async function rewindFinder(device: StepDevice, previous: View, before: FinderTrack, fresh: View, signal: AbortSignal) {
  signal.throwIfAborted();
  screenAvailable(fresh);
  if (!finderPlayer(fresh) || !sameVerifiedVisualWindow(previous, fresh)) throw Error('STALE_OBSERVATION');
  const track = await finderTrack(await observationImage(device, fresh), fresh);
  if (!track || !sameTrack(before, track) || track.percent <= before.percent || track.percent - before.percent > 10 ||
      track.percent < 1 || track.percent > 99) throw Error('RECORDING_VIDEO_START_UNVERIFIED');
  const step = { kind: 'swipe' as const, from: { x: track.x, y: track.y },
    to: { x: track.left / 5, y: track.y }, duration: 560 };
  checkVisualTarget(fresh, step);
  signal.throwIfAborted();
  await device.perform(step, fresh, undefined, signal);
  return track;
}

// During a seek the player can expand the thumb and hide the collapsed
// track. By the next usable screenshot a short video may be several percent
// into playback. Use the measured pre-seek rate, with a hard upper bound.
export function verifiedRestart(before: FinderTrack, moved: FinderTrack, after: FinderTrack, seekAt: number) {
  if (!sameTrack(before, moved) || !sameTrack(moved, after) || after.percent >= moved.percent) return false;
  if (after.percent <= 4) return true;
  const sampleMs = moved.observedAt - before.observedAt;
  const waitMs = after.observedAt - seekAt;
  if (sampleMs < 250 || sampleMs > 12000 || waitMs <= 0 || waitMs > 15000) return false;
  const rate = (moved.percent - before.percent) / sampleMs;
  return rate > 0 && after.percent <= Math.min(18, 2 + rate * (waitMs + 1250)) &&
    moved.percent - after.percent >= 2;
}
