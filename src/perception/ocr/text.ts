import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { visionHelper as helper } from '../../paths.js';
import { ScreenTextPool } from './pool.js';
import { observationImage, screenshotSize } from '../capture.js';
import { executeStep } from '../../execution/executor.js';
import { checkVisualTarget, guardObservation, screenAvailable, type StepDevice, type View } from '../../execution/step-model.js';

export type ScreenTextLine = { text: string; confidence: number; x: number; y: number };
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

function recognizeAppleText(image: Buffer, signal: AbortSignal): Promise<ScreenTextLine[]> {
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
}

export const recognizePortableText = new ScreenTextPool().recognize;

export const recognizeScreenText: ScreenTextRecognizer = async (image, size, signal) => {
  if (process.platform === 'darwin' && existsSync(helper)) {
    try {
      return await recognizeAppleText(image, signal);
    } catch {
      signal.throwIfAborted();
    }
  }
  return recognizePortableText(image, size, signal);
};

export async function readScreenText(
  device: StepDevice,
  identity: string,
  before: View,
  signal: AbortSignal,
  captured?: Buffer,
  recognize: ScreenTextRecognizer = recognizeScreenText,
  allowUnavailable = false,
) {
  screenAvailable(before);
  signal.throwIfAborted();
  const image = before.visualFallback ? await observationImage(device, before) : captured ?? await device.screenshot();
  const size = screenshotSize(image, before);
  // The conversation can still use this frame for local icon matching or
  // vision. A recorded OCR step must fail if its recognizer is unavailable.
  let unavailable = false;
  let lines: ScreenTextLine[];
  try {
    lines = await recognize(image, size, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!allowUnavailable || !(error instanceof Error && error.message === 'SCREEN_TEXT_UNAVAILABLE')) throw error;
    lines = [];
    unavailable = true;
  }
  const fresh = await device.snapshot();
  signal.throwIfAborted();
  guardObservation(identity, before, { kind: 'check' }, screenAvailable)(fresh);
  return { targets: uniqueTextTargets(lines), view: fresh, image, unavailable };
}

export function uniqueTextTargets(lines: ScreenTextLine[]) {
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
) {
  const { view, targets } = await readScreenText(device, identity, before, signal, undefined, recognize);
  const hit = targets.find((line) => key(line.text) === key(text));
  if (!hit) throw Error('SCREEN_TEXT_NOT_UNIQUE_OR_MISSING');
  if (action === 'check') checkVisualTarget(view, { kind: 'visualTap', point: hit });
  if (action === 'tap') {
    const step = { kind: 'tap' as const, point: { x: hit.x, y: hit.y } };
    const validate = guardObservation(identity, before, step, screenAvailable);
    validate(view);
    await executeStep(device, identity, step, validate, signal);
  }
}
