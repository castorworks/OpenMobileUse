import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import sharp from 'sharp';
import { projectRoot } from '../../paths.js';
import type { RecordingPacket } from '../recording/types.js';
import type { PreviewFrame } from './live-preview.js';
import { screenrecordPackets, videoFrames } from './preview-h264.js';

export function ffmpeg() {
  // A service re-launched by the existing workbench may not inherit the
  // terminal environment. Keep an optional absolute path on the host only.
  let override = process.env.OMU_FFMPEG_PATH;
  if (!override) {
    const state = process.env.OMU_STATE_DIR || join(homedir(), '.openmobileuse');
    try {
      const file = join(state, 'ffmpeg.json');
      const info = statSync(file);
      if (!info.isFile() || info.size > 8192) throw Error();
      const configured = JSON.parse(readFileSync(file, 'utf8')).executable;
      if (typeof configured !== 'string' || !isAbsolute(configured)) throw Error();
      override = configured;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('RECORDING_FFMPEG_UNAVAILABLE');
    }
  }
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const bundled = join(projectRoot, 'runtime', 'ffmpeg', process.platform + '-' + process.arch, name);
  const candidates = override ? [override] : [bundled, ...(process.env.PATH ?? '').split(delimiter)
    .map(dir => join(dir.replace(/^"(.*)"$/, '$1'), name))];
  for (const file of candidates) {
    if (!isAbsolute(file) || (process.platform === 'win32' && !/\.exe$/i.test(file))) continue;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* Try the next absolute PATH entry. */ }
  }
  throw Error('RECORDING_FFMPEG_UNAVAILABLE');
}

// Feed only bounded raw RGB pixels into the encoder. Neither file names nor
// media/container headers received from a device become FFmpeg inputs.
async function rgb({ data, format }: PreviewFrame) {
  if (!data.length || data.length > 16 * 1024 * 1024 ||
      !(format === 'jpeg' && data.toString('hex', 0, 2) === 'ffd8' ||
        format === 'png' && data.toString('hex', 0, 8) === '89504e470d0a1a0a')) throw Error('RECORDING_VIDEO_INVALID');
  return sharp(data, { limitInputPixels: 32 * 1024 * 1024, failOn: 'error' })
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
    .catch(() => { throw Error('RECORDING_VIDEO_INVALID'); });
}

export async function* encodeImages(first: PreviewFrame, reader: AsyncIterator<PreviewFrame>,
  signal: AbortSignal, stop: AbortController): AsyncGenerator<RecordingPacket> {
  const executable = ffmpeg();
  const pts: number[] = [];
  const firstPtsUs = Math.round(performance.now() * 1000);
  const initial = await rgb(first);
  const { width, height } = initial.info;
  signal.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  // No B frames or frame-rate conversion. One input image corresponds to one
  // output picture. FFmpeg's nominal rate only controls the encoder.
  const child = spawn(executable, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24',
    '-video_size', width + 'x' + height, '-framerate', '30', '-i', 'pipe:0',
    '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
    '-threads', '2', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '15', '-bf', '0',
    '-x264-params', 'repeat-headers=1:aud=1', '-flush_packets', '1', '-f', 'h264', 'pipe:1',
  ], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'] });
  let failure: Error | undefined;
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const cancel = () => {
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
  };
  const failed = (error = Error('RECORDING_ENCODER_FAILED')) => {
    if (!signal.aborted) failure ??= error;
    cancel();
  };
  child.once('error', () => failed());
  child.stdin.on('error', () => failed());
  signal.addEventListener('abort', cancel, { once: true });
  async function feed() {
    let image = initial, time = firstPtsUs;
    while (!signal.aborted) {
      if (image.info.width !== width || image.info.height !== height) throw Error('RECORDING_FORMAT_CHANGED');
      if (pts.length >= 60) throw Error('RECORDING_STREAM_STALLED');
      pts.push(time);
      const timeout = setTimeout(() => failed(Error('RECORDING_STREAM_STALLED')), 10000);
      try {
        await new Promise<void>((resolve, reject) => child.stdin.write(image.data, err =>
          err ? reject(Error('RECORDING_ENCODER_FAILED')) : resolve()));
      } finally { clearTimeout(timeout); }
      signal.throwIfAborted();
      const next = await reader.next();
      if (next.done) break;
      time = Math.max(time + 1, Math.round(performance.now() * 1000));
      if (next.value.format !== first.format) throw Error('RECORDING_FORMAT_CHANGED');
      image = await rgb(next.value);
    }
    child.stdin.end();
  }
  const writing = feed().catch(error => failed(error));
  try {
    for await (const frame of videoFrames(screenrecordPackets(child.stdout))) {
      signal.throwIfAborted();
      const ptsUs = pts.shift();
      if (ptsUs === undefined) throw Error('RECORDING_ENCODER_FAILED');
      yield { track: 'video', data: frame.data, keyFrame: !!frame.keyFrame, config: false,
        width: width + width % 2, height: height + height % 2, ptsUs };
    }
    signal.throwIfAborted();
    if (failure) throw failure;
    // A broken encoder can close stdout without exiting. Do not hold up
    // normal service shutdown while waiting for its process handle.
    const timeout = setTimeout(() => child.kill('SIGKILL'), 1500);
    try {
      if (await closed !== 0 || pts.length) throw Error('RECORDING_ENCODER_FAILED');
    } finally { clearTimeout(timeout); }
  } catch (error) {
    signal.throwIfAborted();
    throw failure ?? error;
  } finally {
    stop.abort();
    signal.removeEventListener('abort', cancel);
    const force = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await Promise.all([closed, writing]); }
    finally { clearTimeout(force); }
  }
}
