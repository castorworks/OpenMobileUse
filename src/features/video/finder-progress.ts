import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { StepDevice, View } from '../../devices/types.js';
import { checkVisualTarget, screenAvailable } from '../../execution/guards.js';
import { observationImage, sameVerifiedVisualWindow, screenshotSize } from '../../perception/capture.js';

export function finderPlayer(view: View) {
  return view.app === 'com.tencent.mm' && /^(?:com\.tencent\.mm)?\.plugin\.finder\.ui\.FinderHomeAffinityUI$/.test(view.window) &&
    view.visualFallback && view.visualEditorInactive === true && !view.visualMotion && view.rotation === 0 &&
    view.width < view.height && !view.controls.length;
}

// Some Android Channels players expose no accessibility controls. Their
// collapsed progress bar has a bright played prefix and a dim remaining
// track on a dark background. Locate both edges and the transition, never
// infer a position from a lone countdown or the activity name.
export async function finderTrack(png: Buffer, view: View) {
  const { width, height } = screenshotSize(png, view);
  if (width < 360 || height < width * 1.4 || width * height > 32000000) return;
  const top = Math.floor(height * .53);
  const bottom = Math.floor(height * .94);
  const data = await sharp(png, { limitInputPixels: 32000000 })
    .extract({ left: 0, top, width, height: bottom - top }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const pad = Math.round(width * .009);
  const gray = (x: number, y: number) => {
    const i = 3 * (width * y + x), value = data[i];
    return Math.abs(value - data[i + 1]) <= 3 && Math.abs(value - data[i + 2]) <= 3 ? value : -1;
  };
  const near = (value: number, nominal: number) => Math.abs(value - nominal) <= 5;
  const rows: { y: number; left: number; right: number; played: number }[] = [];
  for (let y = Math.floor(width * .12); y < bottom - top - pad; y++) {
    const mid = gray(width >> 1, y);
    if (!near(mid, 45) && !near(mid, 108)) continue;
    let left = Math.floor(width * .025), right = width - left;
    while (left < width * .07 && near(gray(left, y), 21)) left++;
    while (right > width * .93 && near(gray(right - 1, y), 21)) right--;
    if (left < width * .035 || left > width * .055 || Math.abs(width - right - left) > 2) continue;
    let x = left;
    while (x < right && near(gray(x, y), 108)) x++;
    const played = x;
    if (x < right && gray(x, y) > 50 && gray(x, y) < 103) x++;
    while (x < right && near(gray(x, y), 45)) x++;
    if (x !== right) continue;
    for (x = left; x < right; x += pad) {
      if (!near(gray(x, y - pad), 21) || !near(gray(x, y + pad), 21)) break;
    }
    if (x >= right) rows.push({ y, left, right, played });
  }
  if (!rows.length || rows.at(-1)!.y - rows[0].y > pad) return;
  // Verify the thickness as well as the horizontal scan. A seek handle or
  // unrelated sheet temporarily covering the line cannot authorize input.
  const edge = Math.round(width * .002);
  const centre = (rows[0].y + rows.at(-1)!.y) / 2;
  const rail = rows.sort((a, b) => Math.abs(a.y - centre) - Math.abs(b.y - centre)).find(({ y, left, right, played }) => {
    for (const dy of [-edge, edge]) {
      for (let x = left + pad; x < right - pad; x += pad) {
        // Rounded end caps are antialiased for several pixels on either side
        // of the transition. The centre scan above still checks every pixel.
        if (Math.abs(x - played) > pad && !near(gray(x, y + dy), x < played ? 108 : 45)) return false;
      }
    }
    return true;
  });
  if (!rail) return;
  const { y, left, right, played } = rail;
  // Match the stationary caption immediately above the track. No caption
  // text or screenshot is persisted or sent to a model.
  const caption = await sharp(data, { raw: { width, height: bottom - top, channels: 3 } })
    .extract({ left, top: y - Math.floor(width * .112), width: right - left, height: Math.floor(width * .09) })
    .greyscale().resize(128, 16, { fit: 'fill' }).threshold(65).raw().toBuffer();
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
  // The series prompt changes a few antialiased caption pixels near the
  // end. Bound the tolerance by actual text coverage, not the blank region.
  if (a.key === b.key) return true;
  const budget = Math.floor(Math.min(a.ink, b.ink) * .025);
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

// During a seek WeChat briefly expands the thumb and hides the collapsed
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
