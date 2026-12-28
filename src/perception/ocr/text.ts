import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import sharp from 'sharp';
import { visionHelper as helper } from '../../paths.js';
import { ScreenTextPool } from './pool.js';
import { recognizeRapidText } from './rapidocr.js';
import { isVerifiedAndroidFrame, observationImage, sameVerifiedTextSurface, sameVerifiedVisualWindow, screenshotSize } from '../capture.js';
import { recognitionImage, statusBarFraction } from '../image/status-bar.js';
import { executeStep } from '../../execution/executor.js';
import { checkVisualTarget, guardObservation, screenAvailable, type Control, type Point, type StepDevice, type View } from '../../execution/step-model.js';

export type ScreenTextLine = { text: string; confidence: number; x: number; y: number; appearance?: 'orangeHeader' };
export type ScreenTextRecognizer = (
  image: Buffer,
  size: { width: number; height: number; singleLine?: boolean },
  signal: AbortSignal,
) => Promise<ScreenTextLine[]>;
const key = (text: string) =>
  text
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');

const recognizeAppleText: ScreenTextRecognizer = (image, _size, signal) => {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [], { timeout: 8000, signal, maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err) return reject(Error('SCREEN_TEXT_UNAVAILABLE'));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(Error('SCREEN_TEXT_UNAVAILABLE'));
      }
    });
    child.stdin!.on('error', () => reject(Error('SCREEN_TEXT_UNAVAILABLE')));
    child.stdin!.end(image);
  });
};

export const recognizePortableText = new ScreenTextPool().recognize;

// Only an unavailable engine can fall back. A successful empty or uncertain
// reading must not get a second chance to turn into a tap on another engine.
export function withTextFallback(primary: ScreenTextRecognizer, fallback: ScreenTextRecognizer): ScreenTextRecognizer {
  let retryAfter = 0;
  return async (image, size, signal) => {
    signal.throwIfAborted();
    if (performance.now() < retryAfter) return fallback(image, size, signal);
    try {
      return await primary(image, size, signal);
    } catch (err) {
      signal.throwIfAborted();
      if (!(err instanceof Error && err.message === 'SCREEN_TEXT_UNAVAILABLE')) throw err;
      // Avoid repeatedly starting a broken native runtime on every observation.
      retryAfter = performance.now() + 30_000;
      return fallback(image, size, signal);
    }
  };
}

const portable = process.env.OMU_DISABLE_RAPIDOCR === '1' ? recognizePortableText
  : withTextFallback(recognizeRapidText, recognizePortableText);
export const recognizeScreenText: ScreenTextRecognizer = process.platform === 'darwin' && existsSync(helper)
  ? withTextFallback(recognizeAppleText, portable) : portable;

// The visitor header uses white lettering inside an orange pill. Whole-page
// OCR often merges it with a moving suggestion. Recover only the actual
// label from the distinctive high-contrast channel, never the suggestion.
export async function screenLines(view: View, image: Buffer, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  const size = screenshotSize(image, view);
  const lines = await recognize(image, size, signal);
  if (view.app !== 'com.sina.weibo' || !/^(?:com\.sina\.weibo)?\.VisitorMainTabActivity$/.test(view.window)
      || !view.visualFallback || view.rotation !== 0 || size.height < size.width * 1.6) return lines;
  signal.throwIfAborted();
  const scale = size.width / 1080;
  const area = { left: Math.round(865 * scale), top: Math.round(135 * scale),
    width: Math.round(150 * scale), height: Math.round(75 * scale) };
  try {
    const crop = sharp(image).extract(area);
    const { data, info } = await crop.clone().removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    let orange = 0;
    for (let i = 0; i < data.length; i += info.channels)
      if (data[i] > 220 && data[i+1] > 85 && data[i+1] < 205 && data[i+2] < 110) orange++;
    if (orange < area.width * area.height * .55) return lines;
    // A word at some other location cannot inherit the header's colour.
    const existing = lines.filter(l => key(l.text) === '搜索');
    if (existing.length) return lines.map(l => existing.length === 1 && l === existing[0] &&
        l.x * size.width > area.left && l.x * size.width < area.left + area.width &&
        l.y * size.height > area.top && l.y * size.height < area.top + area.height && l.confidence >= .9
      ? { ...l, appearance: 'orangeHeader' as const } : l);
    const blue = await crop.extractChannel('blue').png().toBuffer();
    const mono = await sharp(blue).negate().resize(150, 75, { fit: 'fill' })
      .extend({ top: 18, bottom: 18, left: 20, right: 20, background: 'white' }).png().toBuffer();
    const [line, extra] = await recognize(mono, { width: 190, height: 111, singleLine: true }, signal);
    if (extra || !line || !(line.confidence >= .9 && line.confidence <= 1) || key(line.text) !== '搜索' ||
        !(line.x > .3 && line.x < .7 && line.y > .28 && line.y < .72)) return lines;
    return [...lines, { text: key(line.text), confidence: line.confidence, appearance: 'orangeHeader' as const,
      x: (area.left + area.width * (line.x * 190 - 20) / 150) / size.width,
      y: (area.top + area.height * (line.y * 111 - 18) / 75) / size.height }];
  } catch {
    signal.throwIfAborted();
    return lines;
  }
}

// Used only for an attempted search write. Never read suggestions outside the editor.
export async function matchesInputCrop(device: StepDevice, view: View, field: Control, expected: string,
  signal: AbortSignal, recognize: ScreenTextRecognizer = recognizeScreenText) {
  if (!device.screenshot || !field.editable || !field.focused || field.secret || field.value || field.showingHint ||
      !expected.trim() || expected.trim() !== expected || /[\r\n]/.test(expected) ||
      view.controls.some(c => c.secret || (c.editable && c !== field))) return false;
  screenAvailable(view);
  const b = field.bounds;
  if (b.x < 0 || b.y < 0 || b.x + b.width > view.width || b.y + b.height > view.height ||
      b.height > view.height / 6 || b.width < b.height) return false;
  try {
    const image = await device.screenshot();
    const size = screenshotSize(image, view);
    const sx = size.width / view.width, sy = size.height / view.height;
    const left = Math.ceil(b.x * sx), top = Math.ceil(b.y * sy);
    const width = Math.floor((b.x + b.width) * sx) - left, height = Math.floor((b.y + b.height) * sy) - top;
    // Binarize the short line to suppress a coloured insertion caret. The
    // recognizer can insert spaces between adjacent Han glyphs.
    const crop = await sharp(image).extract({ left, top, width, height }).threshold(115).png().toBuffer();
    const [line, other] = await recognize(crop, { width, height, singleLine: true }, signal);
    signal.throwIfAborted();
    const text = line?.text.trim().normalize('NFC');
    return !!line && !other && line.confidence >= 0.85 &&
      (text === expected.normalize('NFC') || text.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '') === expected.normalize('NFC'));
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function readScreenText(
  device: StepDevice,
  identity: string,
  before: View,
  signal: AbortSignal,
  captured?: Buffer,
  recognize: ScreenTextRecognizer = recognizeScreenText,
  { allowUnavailable, allowDynamicRead, verifyRows, includeStatusBar, singleFrame }: {
    allowUnavailable?: boolean; allowDynamicRead?: boolean; verifyRows?: boolean; includeStatusBar?: boolean;
    singleFrame?: boolean;
  } = {},
) {
  screenAvailable(before);
  signal.throwIfAborted();
  if (singleFrame && !isVerifiedAndroidFrame(before)) throw Error('STALE_OBSERVATION');
  const image = before.visualFallback ? await observationImage(device, before) : captured ?? await device.screenshot();
  const size = screenshotSize(image, before);
  const recognition = await recognitionImage(before, image, includeStatusBar);
  signal.throwIfAborted();
  const confirm = async (view: View) => {
    const next = await observationImage(device, view);
    return screenLines(view, await recognitionImage(view, next, includeStatusBar), signal, recognize);
  };
  if (!singleFrame && before.visualFallback && allowDynamicRead && verifyRows) {
    // Both frames are independently authenticated before use. Overlap the
    // first OCR pass with reading the second frame, without changing the
    // post-decision check or offering any actionable OCR targets.
    const [initial, followup] = await Promise.allSettled([
      screenLines(before, recognition, signal, recognize),
      (async () => {
        const view = await device.snapshot();
        signal.throwIfAborted();
        screenAvailable(view);
        if (!sameVerifiedTextSurface(before, view)) throw Error('STALE_OBSERVATION');
        return { view, confirmation: await confirm(view) };
      })(),
    ]);
    signal.throwIfAborted();
    if (followup.status === 'rejected') throw followup.reason;
    if (initial.status === 'rejected') throw initial.reason;
    return { targets: [], image, recognition, view: followup.value.view, unavailable: false,
      changing: { lines: initial.value, confirmation: followup.value.confirmation } };
  }
  // The conversation can still use this frame for local icon matching or
  // vision. A recorded OCR step must fail if its recognizer is unavailable.
  let unavailable = false;
  let lines: ScreenTextLine[];
  try {
    lines = singleFrame ? await recognize(recognition, size, signal) : await screenLines(before, recognition, signal, recognize);
  } catch (error) {
    signal.throwIfAborted();
    if (!allowUnavailable || !(error instanceof Error && error.message === 'SCREEN_TEXT_UNAVAILABLE')) throw error;
    lines = [];
    unavailable = true;
  }
  const top = includeStatusBar ? 0 : statusBarFraction(before);
  if (singleFrame) {
    // Keep repeated text for layout context without offering ambiguous tap refs.
    signal.throwIfAborted();
    return { targets: uniqueTextTargets(lines, top), observedLines: lines, view: before, image, recognition, unavailable };
  }
  const fresh = await device.snapshot();
  signal.throwIfAborted();
  if (allowDynamicRead && !unavailable &&
      before.visualFallback?.fingerprint !== fresh.visualFallback?.fingerprint && sameVerifiedVisualWindow(before, fresh)) {
    screenAvailable(fresh);
    const confirmation = await confirm(fresh);
    signal.throwIfAborted();
    // These are candidate readings only. Never give a caller actionable
    // targets from a changing image, even when the text matches.
    return { targets: [], view: fresh, image, recognition, unavailable, changing: { lines, confirmation } };
  }
  guardObservation(identity, before, { kind: 'check' }, screenAvailable)(fresh);
  const targets = uniqueTextTargets(lines, top);
  const excluded = top ? lines.filter(line => line.y < top) : [];
  return { targets, excluded, view: fresh, image, recognition, unavailable };
}

export function uniqueTextTargets(lines: ScreenTextLine[], top = 0) {
  // Ignore detections in the blank strip before counting duplicate labels.
  if (top) lines = lines.filter(line => line.y >= top);
  // Count every occurrence, including low-confidence ones, before offering unique text as a target.
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(key(line.text), (counts.get(key(line.text)) || 0) + 1);
  return lines.filter(
    (line) =>
      key(line.text).length > 0 &&
      line.text.length <= 160 &&
      counts.get(key(line.text)) === 1 &&
      line.confidence >= 0.5 &&
      line.x > 0 &&
      line.x < 1 &&
      line.y > 0 &&
      line.y < 1,
  );
}

export async function executeTextTarget(
  device: StepDevice,
  identity: string,
  before: View,
  text: string,
  action: 'tap' | 'check',
  signal: AbortSignal,
  recognize?: ScreenTextRecognizer,
  observedPoint?: Point & { statusBar?: true },
  includeStatusBar = false,
) {
  const { view, targets } = await readScreenText(device, identity, before, signal, undefined, recognize, { includeStatusBar });
  const hit = targets.find((line) => key(line.text) === key(text));
  if (!hit) throw Error('SCREEN_TEXT_NOT_UNIQUE_OR_MISSING');
  // Live OCR refs are rounded to 0.01. A different row with the same
  // wording cannot inherit the prior action or serve as its finish proof.
  if (observedPoint && (Math.abs(observedPoint.x - hit.x) > .01 || Math.abs(observedPoint.y - hit.y) > .01))
    throw Error('STALE_OBSERVATION');
  // An explicit status query can cite independently re-read text. It can
  // never turn a system indication into a tappable application control.
  const top = statusBarFraction(before), freshTop = statusBarFraction(view);
  if (observedPoint?.statusBar && hit.y >= top) throw Error('STALE_OBSERVATION');
  if (hit.y < top || hit.y < freshTop) {
    if (action === 'check' && includeStatusBar && observedPoint?.statusBar && top === freshTop &&
        !view.visualMotion) return;
    throw Error('VISUAL_TARGET_UNCLEAR');
  }
  if (action === 'check') checkVisualTarget(view, { kind: 'visualTap', point: hit });
  if (action === 'tap') {
    const step = { kind: 'tap' as const, point: { x: hit.x, y: hit.y } };
    const validate = guardObservation(identity, before, step, screenAvailable);
    validate(view);
    await executeStep(device, identity, step, validate, signal);
  }
}
