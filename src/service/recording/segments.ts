import { writeRecording } from './mp4.js';
import type { RecordingPacket } from './types.js';

// A segment ends only at an independently decodable video frame. Audio
// travels on a separate socket and may lead or trail that frame. Hold just
// the packets whose destination is not yet known, with a hard stall limit.
export async function writeSegments(
  packets: AsyncIterable<RecordingPacket>, audio: boolean, segmentSeconds: number | undefined,
  output: () => string, ready: () => void, publish: (durationMs: number) => Promise<void>,
) {
  const interval = segmentSeconds === undefined ? Infinity : segmentSeconds * 1e6;
  const source = packets[Symbol.asyncIterator]();
  const pending: RecordingPacket[] = [];
  let headers: RecordingPacket[] = [];
  let disconnected: Error | undefined;
  let started = false;
  try {
    do {
      const part: { headers?: RecordingPacket[]; nextPtsUs?: number } = {};
      async function* current() {
        yield* headers;
        let threshold: number | undefined;
        let boundary: RecordingPacket | undefined;
        const held: RecordingPacket[] = [];
        let bytes = 0;
        for (;;) {
          let packet = pending.pop();
          if (!packet) {
            try {
              const next = await source.next();
              if (next.done) break;
              packet = next.value;
            } catch (error) {
              // Seal a usable prefix before the caller reconnects. Other
              // failures (including revocation) must not publish this file.
              if (!(error instanceof Error) || error.message !== 'RECORDING_DISCONNECTED' || !part.headers) throw error;
              disconnected = error;
              break;
            }
          }
          if (packet.track === 'audio' && !audio) continue;
          if (packet.config) {
            yield packet;
            continue;
          }
          const video = packet.track === 'video';
          if (video && packet.keyFrame) threshold ??= packet.ptsUs + interval;
          if (threshold === undefined || !part.headers || packet.ptsUs < (boundary?.ptsUs ?? threshold)) {
            yield packet;
            continue;
          }
          if (video && !boundary) {
            // Until the first eligible key frame arrives, any earlier
            // audio belongs in this file, including after the nominal cut.
            while (held.length && held[0].ptsUs < packet.ptsUs) {
              const sound = held.shift()!;
              bytes -= sound.data.length;
              yield sound;
            }
            if (!packet.keyFrame) {
              yield packet;
              continue;
            }
            boundary = packet;
          }
          held.push(packet);
          bytes += packet.data.length;
          if (bytes > 32 * 1024 * 1024 || held.length > 8192) throw Error('RECORDING_STREAM_STALLED');
          if (!boundary) continue;
          // Commit a cut only once both tracks can start the next file.
          // At this point either only audio or only video was held up.
          if (audio && video && held[0].track === 'video') continue;
          part.nextPtsUs = boundary.ptsUs;
          const first = held.pop()!;
          // Replay the first sample from each track before any queued
          // deltas, so the next file has its clock origin immediately.
          for (let i = held.length - 1; i >= 0; i--) pending.push(held[i]);
          pending.push(first);
          return;
        }
        // Stopped while awaiting the other track. Keep the tail in the
        // current MP4 rather than creating an empty or audio-less file.
        yield* held;
      }
      const { durationMs } = await writeRecording(output(), current(), audio, () => {
        if (!started) ready();
        started = true;
      }, part);
      await publish(durationMs);
      if (disconnected) throw disconnected;
      headers = part.headers!;
    } while (pending.length);
  } finally {
    await source.return?.();
  }
}
