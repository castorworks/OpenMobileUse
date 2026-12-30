import { randomUUID } from 'node:crypto';
import { constants, copyFile, link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ApiError, type ApiClient, type RecordingOptions, type ScreenRecording } from '../api/client.js';
import { uuid } from './artifacts.js';
import { recordingAnswer } from '../service/recording/commands.js';

export const recordingFlags = {
  'allow-silent': { type: 'boolean' },
  'no-audio': { type: 'boolean' }, 'record-mode': { type: 'string' },
  'video-count': { type: 'string' }, 'from-current': { type: 'boolean' },
  'same-author': { type: 'boolean' },
  'auto-crop': { type: 'boolean' },
  'segment-seconds': { type: 'string' }, 'reconnect-attempts': { type: 'string' },
} as const;

function videoArgs(args: string[]) {
  return parseArgs({ args, options: {
    json: { type: 'boolean' }, device: { type: 'string' }, id: { type: 'string' },
    'duration-seconds': { type: 'string' }, output: { type: 'string' }, part: { type: 'string' },
    ...recordingFlags,
  } }).values;
}

function integer(text: string, min: number, max: number) {
  if (!/^(?:0|[1-9]\d{0,4})$/.test(text) || Number(text) < min || Number(text) > max)
    throw Error('INVALID_VIDEO_OPTIONS');
  return Number(text);
}

export function recordingOptions(seconds: string | undefined, values: ReturnType<typeof videoArgs>): RecordingOptions | undefined {
  if (seconds === undefined && !Object.keys(recordingFlags).some(key => Object.hasOwn(values, key))) return;
  const { 'record-mode': mode, 'video-count': count, 'from-current': current,
    'segment-seconds': segment, 'reconnect-attempts': retries } = values;
  const auto = mode === 'video' && seconds === undefined;
  if (auto) seconds = '1800';
  if (seconds === undefined || (mode !== undefined && mode !== 'timed' && mode !== 'video' && mode !== 'live') ||
      (mode !== 'video' && (count !== undefined || current || values['same-author'] || values['auto-crop'])) ||
      (mode === 'video' && segment !== undefined) ||
      (mode !== 'live' && retries !== undefined)) throw Error('INVALID_VIDEO_OPTIONS');
  return {
    durationSeconds: integer(seconds, 1, 14400), audio: !values['no-audio'],
    ...(auto && !current && !count && { detectLoop: true }),
    ...(values['allow-silent'] && { allowSilent: true }),
    ...(mode && { mode }),
    ...(count !== undefined && { count: integer(count, 1, 20) }),
    ...(current && { fromStart: false }),
    ...(values['same-author'] && { sameAuthor: true }),
    ...(values['auto-crop'] && { autoCrop: true }),
    ...(segment !== undefined && { segmentSeconds: integer(segment, 10, 3600) }),
    ...(retries !== undefined && { reconnectAttempts: integer(retries, 0, 5) }),
  };
}

async function download(api: ApiClient, id: string, output: string, part?: number) {
  const existing = await lstat(output).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw Object.assign(Error('EEXIST'), { code: 'EEXIST' });
  const temporary = join(dirname(output), '.omu-' + randomUUID() + '.part');
  const file = await open(temporary, 'wx', 0o600);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const idle = setTimeout(cancel, 60000);
  try {
    const response = await api.downloadRecording(id, { signal: controller.signal, part });
    const sizeBytes = Number(response.headers.get('Content-Length'));
    const reader = response.body!.getReader();
    let received = 0;
    try {
      for (;;) {
        idle.refresh();
        const { done, value } = await reader.read().catch(() => { throw new ApiError('VIDEO_DOWNLOAD_INTERRUPTED', 0); });
        if (done) break;
        received += value.length;
        if (received > sizeBytes) throw new ApiError('API_INVALID_RESPONSE', 200);
        await file.writeFile(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (received !== sizeBytes) throw new ApiError('API_INVALID_RESPONSE', 200);
    await file.sync();
    await file.close();
    controller.signal.throwIfAborted();
    // Also protect a file created by someone else during the transfer.
    // Hard links publish atomically on APFS/NTFS. Portable volumes may lack them.
    await link(temporary, output).catch(async error => {
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(error.code)) throw error;
      await copyFile(temporary, output, constants.COPYFILE_EXCL);
    });
    return { id, output, sizeBytes, ...(part !== undefined && { part }) };
  } finally {
    clearTimeout(idle);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    await file.close().catch(() => {});
    await unlink(temporary);
  }
}

// The server owns capture and post-processing. Only the caller can select
// the destination on its own host. Never send a client path to the server.
export async function finishVideoTask(api: ApiClient, started: ScreenRecording, message: string, output?: string) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  const deadline = AbortSignal.timeout((started.durationSeconds + 900) * 1000);
  try {
    const item = await api.waitRecording(started.id, { signal: AbortSignal.any([controller.signal, deadline]) });
    const result = { screenRecording: item, answer: recordingAnswer(item, /\p{Script=Han}/u.test(message)) };
    if (item.status !== 'completed') return { ...result, status: 'failed', reason: item.reason || 'RECORDING_FAILED' };
    if (item.mode === 'video' && (item.stopReason !== 'videoEnded' || item.completedVideos !== item.count))
      return { ...result, status: 'failed', reason: 'RECORDING_END_UNVERIFIED' };
    if (item.autoCrop && (!item.parts?.length || !item.parts.every(part => part.crop)))
      return { ...result, status: 'failed', reason: 'RECORDING_CROP_UNVERIFIED' };
    const base = output ?? join(homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos',
      'OpenMobileUse', item.id + '.mp4');
    await mkdir(dirname(base), { recursive: true, mode: 0o700 });
    const files = [];
    if (item.parts && item.parts.length > 1) {
      for (const part of item.parts) {
        controller.signal.throwIfAborted();
        files.push(await download(api, item.id, base.slice(0, -4) + '-' + part.index + '.mp4', part.index));
      }
    } else files.push(await download(api, item.id, base));
    return { ...result, status: 'succeeded', files };
  } catch (error) {
    if (controller.signal.aborted) await api.stopRecording(started.id).catch(() => {});
    const reason = controller.signal.aborted ? 'CANCELLED' : deadline.aborted ? 'RECORDING_WAIT_TIMEOUT' :
      (error as NodeJS.ErrnoException)?.code ?? 'RECORDING_EXPORT_FAILED';
    return { status: 'failed', reason, screenRecording: await api.getRecording(started.id).catch(() => started) };
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

export async function videoCommand(api: ApiClient, [action, ...args]: string[]) {
  const values = videoArgs(args);
  const { id, device, output, part } = values;
  const options = recordingOptions(values['duration-seconds'], values);
  if ((action !== 'download' && (output !== undefined || part !== undefined)) ||
      (action !== 'start' && options)) throw Error('INVALID_VIDEO_OPTIONS');
  if (action === 'start' || action === 'list') {
    if (!device || !uuid.test(device) || id !== undefined) throw Error('INVALID_VIDEO_OPTIONS');
    if (action === 'list') return api.listRecordings(device);
    if (!options) throw Error('INVALID_VIDEO_OPTIONS');
    return api.startRecording({ deviceId: device, ...options });
  }
  if (!id || !uuid.test(id) || device !== undefined) throw Error('INVALID_VIDEO_OPTIONS');
  if (action === 'stop') return api.stopRecording(id);
  if (action === 'status') return api.getRecording(id);
  if (action === 'download' && output && extname(output).toLowerCase() === '.mp4')
    return download(api, id, output, part === undefined ? undefined : integer(part, 1, 2000));
  throw Error('INVALID_VIDEO_OPTIONS');
}
