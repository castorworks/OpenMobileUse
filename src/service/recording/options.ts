import type { Platform } from '../../devices/types.js';
import { ServiceError } from '../../storage/run-store.js';
import type { RecordingOptions } from './types.js';

const integer = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

// Apply defaults consistently before submitting a task or opening a recorder.
// Copy only option fields. HTTP requests also contain the device identifier.
export function recordingSettings(options: RecordingOptions, platform: Platform): RecordingOptions {
  const invalid = () => new ServiceError(422, 'INVALID_RECORDING_OPTIONS');
  if (!options || !integer(options.durationSeconds, 1, 14400)) throw invalid();
  const { durationSeconds, mode = 'timed', audio = platform === 'android', count, fromStart, sameAuthor, autoCrop,
    reconnectAttempts, segmentSeconds } = options;
  if (typeof audio !== 'boolean' || !['timed', 'video', 'live'].includes(mode)) throw invalid();
  if (audio && platform !== 'android') throw new ServiceError(422, 'RECORDING_AUDIO_UNAVAILABLE');
  const value = { durationSeconds, audio, mode };
  if (mode === 'video') {
    if (segmentSeconds !== undefined || reconnectAttempts !== undefined ||
        (autoCrop !== undefined && typeof autoCrop !== 'boolean') ||
        (count !== undefined && !integer(count, 1, 20)) ||
        (sameAuthor !== undefined && typeof sameAuthor !== 'boolean') ||
        (fromStart !== undefined && typeof fromStart !== 'boolean')) throw invalid();
    return { ...value, count: count ?? 1, fromStart: fromStart ?? true, sameAuthor: sameAuthor ?? false,
      ...(autoCrop && { autoCrop }) };
  }
  if (count !== undefined || fromStart !== undefined || sameAuthor !== undefined || autoCrop !== undefined ||
      (segmentSeconds !== undefined && !integer(segmentSeconds, 10, 3600))) throw invalid();
  if (mode === 'live') {
    if (reconnectAttempts !== undefined && !integer(reconnectAttempts, 0, 5)) throw invalid();
    return { ...value, segmentSeconds: segmentSeconds ?? 600, reconnectAttempts: reconnectAttempts ?? 3 };
  }
  if (reconnectAttempts !== undefined) throw invalid();
  return { ...value, segmentSeconds };
}
