import type { Target } from '../../devices/types.js';
import type { RecordingPacket } from '../recording/types.js';
import { harmonyPreview } from './harmony-preview.js';
import { hosPreview } from './hos-preview.js';
import type { PreviewFrame } from './live-preview.js';
import { encodeImages } from './recording-encoder.js';

const start = Buffer.of(0, 0, 1);

// HOScrcpy supplies only Annex B access units. Read the displayed dimensions
// from the SPS (H.264 7.3.2.1.1), including cropping and interlaced fields.
// videoFrames always prepends SPS and PPS to a key frame.
function dimensions(frame: Buffer) {
  const offset = frame.indexOf(start) + start.length;
  const end = frame.indexOf(start, offset);
  if ((offset !== 3 && offset !== 4) || (frame[offset] & 31) !== 7 || end < offset + 5 || end - offset > 65536)
    throw Error('RECORDING_VIDEO_INVALID');
  const bytes: number[] = [];
  for (let i = offset + 4; i < end; i++) {
    if (frame[i] === 3 && frame[i - 1] === 0 && frame[i - 2] === 0) continue;
    bytes.push(frame[i]);
  }
  let pos = 0;
  const bit = () => {
    if (pos >= bytes.length * 8) throw Error('RECORDING_VIDEO_INVALID');
    const index = pos++;
    return bytes[index >> 3] >> (7 - (index & 7)) & 1;
  };
  // Unsigned Exp-Golomb. Signed fields take the same number of bits.
  const ue = () => {
    let zeros = 0, n = 1;
    while (!bit()) if (++zeros > 30) throw Error('RECORDING_VIDEO_INVALID');
    while (zeros--) n = n * 2 + bit();
    return n - 1;
  };
  ue(); // seq_parameter_set_id
  let chroma = 1;
  if ([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144, 244].includes(frame[offset + 1])) {
    chroma = ue();
    if (chroma > 3) throw Error('RECORDING_VIDEO_INVALID');
    if (chroma === 3) bit();
    ue(); ue(); bit(); // bit depths and transform bypass
    if (bit()) for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
      if (!bit()) continue;
      let scale = 8;
      for (let j = 0; j < (i < 6 ? 16 : 64) && scale; j++) {
        const code = ue();
        scale = (scale + (code & 1 ? (code + 1) / 2 : -code / 2)) & 255;
      }
    }
  }
  ue(); // log2_max_frame_num_minus4
  const order = ue();
  if (order === 0) ue();
  else if (order === 1) {
    bit(); ue(); ue();
    const count = ue();
    if (count > 255) throw Error('RECORDING_VIDEO_INVALID');
    for (let i = 0; i < count; i++) ue();
  } else if (order !== 2) throw Error('RECORDING_VIDEO_INVALID');
  ue(); bit(); // reference frames, gaps flag
  let width = (ue() + 1) * 16, height = (ue() + 1) * 16;
  const fields = 2 - bit();
  if (fields === 2) bit();
  bit(); // direct_8x8_inference_flag
  if (bit()) {
    width -= (ue() + ue()) * (chroma === 1 || chroma === 2 ? 2 : 1);
    height -= (ue() + ue()) * (chroma === 1 ? 2 : 1);
  }
  height *= fields;
  if (width <= 0 || height <= 0 || width > 8192 || height > 8192) throw Error('RECORDING_VIDEO_INVALID');
  return { width, height };
}

// A preview can switch between stills and H.264. A recording must commit
// to one stream. Prefer HOScrcpy, leaving an existing viewer's encoder
// alone. If unavailable, stay on the HDC screenshot path for this segment.
export async function* harmonyRecordingFrames(target: Target, signal: AbortSignal, connect = hosPreview) {
  const startup = new AbortController();
  const timeout = setTimeout(() => startup.abort(), 18000);
  let started = false;
  try {
    for await (const frame of connect(target.id, AbortSignal.any([signal, startup.signal]))) {
      clearTimeout(timeout);
      signal.throwIfAborted();
      started = true;
      yield frame;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (started) throw Error('RECORDING_DISCONNECTED', { cause: error });
  } finally {
    clearTimeout(timeout);
  }
  signal.throwIfAborted();
  if (started) throw Error('RECORDING_DISCONNECTED');
  yield* harmonyPreview(target, signal, true);
}

type Frames = AsyncIterable<PreviewFrame> | ((signal: AbortSignal) => AsyncIterable<PreviewFrame>);

export async function* platformRecording(target: Target, signal: AbortSignal, frames: Frames): AsyncGenerator<RecordingPacket> {
  if (target.platform !== 'ios' && target.platform !== 'harmony') throw Error('RECORDING_UNSUPPORTED');
  signal.throwIfAborted();
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const source = typeof frames === 'function' ? frames(active) : frames;
  const reader = source[Symbol.asyncIterator]();
  try {
    const first = await reader.next();
    if (first.done) throw Error('RECORDING_DISCONNECTED');
    if (first.value.format !== 'h264') {
      yield* encodeImages(first.value, reader, active, stop);
      return;
    }
    let size: ReturnType<typeof dimensions> | undefined;
    let ptsUs = -1;
    for (let item: IteratorResult<PreviewFrame> = first; !item.done; item = await reader.next()) {
      active.throwIfAborted();
      const { data, keyFrame, format } = item.value;
      if (format !== 'h264') throw Error('RECORDING_FORMAT_CHANGED');
      if (keyFrame) size = dimensions(data);
      if (!size) continue;
      // Neither HOScrcpy nor WDA transmits device PTS. Preserve the actual
      // arrival intervals, including pauses on a stationary screen.
      ptsUs = Math.max(ptsUs + 1, Math.round(performance.now() * 1000));
      yield { track: 'video', data, ptsUs, config: false, keyFrame: !!keyFrame, ...size };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.message.startsWith('RECORDING_')) throw error;
    if (error instanceof Error && /^(?:WDA_UNAVAILABLE|INVALID_WDA_STATUS)$/.test(error.message))
      throw Error('RECORDING_WDA_UNAVAILABLE', { cause: error });
    throw Error('RECORDING_DISCONNECTED', { cause: error });
  } finally {
    stop.abort();
    await reader.return?.();
  }
}
