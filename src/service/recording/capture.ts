import type { Target } from '../../devices/types.js';
import { rm } from 'node:fs/promises';
import { autoCropRecording } from './autocrop.js';
import type { ServiceDrivers } from '../devices/drivers.js';
import { writeRecording } from './mp4.js';
import { monitorPlayback, type Player } from './playback.js';
import { writeSegments } from './segments.js';
import type { RecordingStore } from './store.js';
import type { RecordingPacket, ScreenRecording } from './types.js';

// Normal boundaries seal the current file. All other aborts carry their
// original cause through the producer, including authorization loss.
export const gracefulStop = new Error('RECORDING_STOP');
const itemEnd = new Error('RECORDING_ITEM_END');

async function* packets(source: AsyncIterable<RecordingPacket>, signal: AbortSignal) {
  try {
    for await (const packet of source) {
      if (signal.aborted) break;
      yield packet;
    }
    if (!signal.aborted) throw Error('RECORDING_DISCONNECTED');
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (signal.reason !== gracefulStop && signal.reason !== itemEnd) throw signal.reason;
}

export async function captureItem(
  value: ScreenRecording, target: Target, drivers: ServiceDrivers, store: RecordingStore,
  parent: AbortSignal, player: Player | undefined, started: () => void, verify: () => void,
  abortPlayback: (error: unknown) => void,
) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([parent, cancel.signal]);
  signal.throwIfAborted();
  const path = () => store.temporary(value.id, value.parts && value.parts.length + 1);
  const publish = (durationMs: number) => store.publish(value, durationMs, () => {
    // A lost transport may leave usable frames behind. Finalize only bytes
    // received before that loss, after checking the grant again.
    if (parent.aborted && parent.reason !== gracefulStop &&
        !(value.mode === 'live' && parent.reason?.message === 'RECORDING_DISCONNECTED')) throw parent.reason;
    verify();
  });
  let monitor: Promise<void> | undefined;
  let verified = false;
  let began = 0;
  const ready = () => {
    began = performance.now();
    signal.throwIfAborted();
    if (!player) return started();
    // Seek/replay after the encoder is ready, so the start of the video is
    // not lost to ADB setup. Never seek again at a live segment boundary.
    monitor = monitorPlayback(player, value, signal, started, () => {
      verified = true;
      cancel.abort(itemEnd);
    }).catch(error => {
      if (!signal.aborted) cancel.abort(error);
    });
  };
  try {
    const input = packets(drivers.recordScreen!(target, signal, value.audio), signal);
    if (value.segmentSeconds) {
      await writeSegments(input, value.audio, value.segmentSeconds, path, ready, publish);
    } else {
      const { durationMs } = await writeRecording(path(), input, value.audio, ready);
      if (!value.parts) return { verified, duration: durationMs };
      if (value.autoCrop && player && verified) {
        const source = path();
        const seek = player.seekAt();
        if ((value.parts.length + 1) === value.count) value.stopReason = 'videoEnded';
        value.status = 'processing';
        store.save(value);
        try {
          const { durationMs: croppedDuration, ...crop } = await autoCropRecording(source, source + '.crop', parent,
            { durationMs, audio: value.audio, finder: player.finder(), loop: player.capturingLoop(),
              seekMs: seek === undefined ? undefined : Math.max(0, seek - began) });
          parent.throwIfAborted();
          await store.publish(value, croppedDuration, verify, crop);
        } catch (error) {
          // Preserve the playable source if processing failed. An interrupted
          // or revoked recording must never publish unapproved bytes.
          if (!parent.aborted) await publish(durationMs);
          throw error;
        } finally {
          await rm(source, { force: true }).catch(() => {});
          await rm(source + '.crop', { force: true }).catch(() => {});
        }
      } else await publish(durationMs);
    }
    return { verified, duration: undefined };
  } catch (error) {
    // Also revoke the player's dispatch signal before awaiting an in-flight
    // observation. It may otherwise seek after the encoder has exited.
    abortPlayback(error);
    throw error;
  } finally {
    cancel.abort();
    await monitor;
  }
}
