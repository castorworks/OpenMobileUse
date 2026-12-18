import { setTimeout as sleep } from 'node:timers/promises';
import { Harmony } from '../../devices/harmony/driver.js';
import type { Target } from '../../devices/types.js';
import { hosPreview } from './hos-preview.js';
import type { BindPreviewTouch, PreviewFrame } from './live-preview.js';

async function screenshot(phone: Harmony, signal: AbortSignal): Promise<PreviewFrame> {
  const data = await phone.screenshot(signal);
  signal.throwIfAborted();
  if (data.length < 45 || data.length > 16 * 1024 * 1024 ||
      data.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
      data.toString('ascii', data.length - 8, data.length - 4) !== 'IEND') throw Error('INVALID_PNG');
  return { format: 'png', data };
}

// The SDK can take several seconds to negotiate a device-specific encoder.
// Keep showing images until an independent frame is actually decodable.
async function* startVideo(phone: Harmony, signal: AbortSignal, connect: typeof hosPreview, bind?: BindPreviewTouch) {
  const cancel = new AbortController();
  const active = AbortSignal.any([signal, cancel.signal]);
  const stream = connect(phone.id, active, undefined, bind);
  let capture: Promise<PreviewFrame | undefined> | undefined;
  try {
    const first = stream.next().then(result => result.value ?? null, () => null);
    for (;;) {
      let frame = await Promise.race([first, sleep(250, undefined, { signal })]);
      if (frame === undefined) {
        // Never queue a second of deltas behind a slow screenshot. Leave
        // that capture to clean up its own files and discard any late PNG.
        capture = screenshot(phone, active).catch(() => undefined);
        frame = await Promise.race([first, capture]);
      }
      signal.throwIfAborted();
      if (frame === undefined) continue;
      if (frame === null) return;
      yield frame;
      if (frame.format === 'png') continue;
      yield* stream;
      return;
    }
  } finally {
    cancel.abort();
    await Promise.all([stream.return(), capture]);
  }
}

// HDC's capture command creates a unique temporary file on each side and
// cleans both up before returning. Never overlap captures or create a run.
export async function* harmonyPreview(
  target: Target, signal: AbortSignal, stillOnly = false, connect = hosPreview, bind?: BindPreviewTouch,
): AsyncGenerator<PreviewFrame> {
  signal.throwIfAborted();
  const phone = new Harmony(target.id, async () => { throw Error('READ_ONLY_PREVIEW'); });
  let retry = 0;
  try {
    while (!signal.aborted) {
      if (!stillOnly && performance.now() >= retry) {
        try { yield* startVideo(phone, signal, connect, bind); }
        catch { signal.throwIfAborted(); }
        signal.throwIfAborted();
        // Also picks up an SDK installed while the preview was open.
        retry = performance.now() + 30_000;
      }
      const start = performance.now();
      yield await screenshot(phone, signal);
      await sleep(Math.max(0, 250 - (performance.now() - start)), undefined, { signal });
    }
  } finally {
    await phone.close();
  }
}
