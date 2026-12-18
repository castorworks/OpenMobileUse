import { execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Target } from '../../devices/types.js';
import { adbPath } from '../../host/toolchain.js';
import { distRoot } from '../../paths.js';
import { ScrcpyTouch } from './android-touch.js';
import { scrcpyPackets, screenrecordPackets, videoFrames } from './preview-h264.js';
import type { BindPreviewTouch, PreviewFrame } from './live-preview.js';

const system = { exec: promisify(execFile), spawn };
const maxPng = 16 * 1024 * 1024;
type Server = { file: string; version: string };

// Keep service credentials and model configuration out of bridge processes.
function toolEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR|ANDROID_HOME|ANDROID_SDK_ROOT|ANDROID_USER_HOME|ANDROID_SDK_HOME|ANDROID_ADB_SERVER_(?:ADDRESS|PORT)|ADB_SERVER_SOCKET|ADB_VENDOR_KEYS)$/i.test(key)));
}

function findServer(): Server | undefined {
  const file = process.env.OMU_SCRCPY_SERVER;
  if (!file) return { file: join(distRoot, 'scrcpy', 'scrcpy-server-v5.1'), version: '5.1' };
  const version = process.env.OMU_SCRCPY_SERVER_VERSION ||
    /^scrcpy-server-v?([\d.]+?)(?:\.jar)?$/.exec(basename(file))?.[1];
  if (isAbsolute(file) && version && /^[2-5]\.\d{1,3}(?:\.\d{1,3})?$/.test(version)) return { file, version };
}

function bridge(target: Target, env: NodeJS.ProcessEnv, tools: typeof system) {
  const adb = adbPath();
  const args = ['-s', target.id];
  const options = { env, windowsHide: true };
  return {
    async run(command: string[], signal?: AbortSignal, timeout = 5000) {
      return (await tools.exec(adb, [...args, ...command], {
        ...options, signal, timeout, encoding: 'buffer', maxBuffer: maxPng,
      })).stdout;
    },
    start(command: string[], parent: AbortSignal) {
      parent.throwIfAborted();
      const abort = new AbortController();
      const signal = AbortSignal.any([parent, abort.signal]);
      const child = tools.spawn(adb, [...args, ...command], { ...options, signal, stdio: ['ignore', 'pipe', 'ignore'] });
      signal.addEventListener('abort', () => child.stdout.destroy(), { once: true });
      const timer = setTimeout(() => abort.abort(), 5000);
      child.once('error', () => abort.abort());
      const closed = new Promise<void>(resolve => child.once('close', () => {
        abort.abort();
        resolve();
      }));
      return {
        signal, output: child.stdout,
        started() { clearTimeout(timer); },
        async stop() {
          clearTimeout(timer);
          abort.abort();
          child.stdout.destroy();
          if (!child.pid || child.exitCode !== null || child.signalCode) return;
          const force = setTimeout(() => child.kill('SIGKILL'), 1000);
          try { await closed; }
          finally { clearTimeout(force); }
        },
      };
    },
  };
}

type Bridge = ReturnType<typeof bridge>;

async function videoSocket(port: number, signal: AbortSignal) {
  // ADB accepts connections before the abstract socket exists. Only scrcpy
  // sends the initial zero byte. Do not consume any of the following header.
  while (true) {
    signal.throwIfAborted();
    const socket = createConnection({ host: '127.0.0.1', port, signal });
    socket.on('error', () => socket.destroy());
    try {
      await once(socket, 'readable', { signal });
      if (socket.read(1)?.[0] === 0) return socket;
    } catch { /* Retry until the launcher exits or the startup timer fires. */ }
    socket.destroy();
    await sleep(80, undefined, { signal });
  }
}

async function* scrcpy(adb: Bridge, server: Server, signal: AbortSignal, touch?: ScrcpyTouch) {
  // ADB push also accepts directories recursively. Never accept a directory,
  // pipe or unbounded input as the optional server archive.
  const file = await stat(server.file);
  if (!file.isFile() || !file.size || file.size > 8 * 1024 * 1024) throw Error('INVALID_SCRCPY_SERVER');
  signal.throwIfAborted();
  const id = randomInt(0x80000000).toString(16).padStart(8, '0');
  const path = '/data/local/tmp/omu-preview-' + id + '.jar';
  let port: number | undefined;
  let cleanup: Promise<unknown> | undefined;
  const release = () => cleanup ??= Promise.allSettled([
    ...(port ? [adb.run(['forward', '--remove', 'tcp:' + port], undefined, 2000)] : []),
    adb.run(['shell', 'rm', '-f', path], undefined, 2000),
  ]);
  try {
    await adb.run(['push', server.file, path], signal);
    signal.throwIfAborted();
    // Wait for ADB's assigned port even if cancelled, so cleanup always
    // targets our own forwarding and never an existing scrcpy instance.
    const assigned = Number((await adb.run(['forward', 'tcp:0', 'localabstract:scrcpy_' + id], undefined, 2500)).toString());
    if (!Number.isInteger(assigned) || assigned <= 0 || assigned > 65535) throw Error('INVALID_FORWARD');
    port = assigned;
    const launcher = adb.start([
      'shell', 'CLASSPATH=' + path, 'app_process', '/', 'com.genymobile.scrcpy.Server', server.version,
      'scid=' + id, 'tunnel_forward=true', 'audio=false', 'control=' + !!touch, 'cleanup=false', 'power_on=false',
      ...(touch ? ['clipboard_autosync=false', 'show_touches=false', 'stay_awake=false', 'power_off_on_close=false'] : []),
      'send_device_meta=false', Number(server.version[0]) >= 4 ? 'send_stream_meta=false' : 'send_codec_meta=false',
      'video_codec=h264', 'max_size=1280', 'max_fps=30', 'video_bit_rate=4000000',
    ], signal);
    launcher.output.resume();
    try {
      const socket = await videoSocket(port, launcher.signal);
      try {
        if (touch) await touch.connect(port, socket, launcher.signal);
        for await (const frame of videoFrames(scrcpyPackets(socket))) {
          signal.throwIfAborted();
          launcher.started();
          // The first picture proves ADB finished forwarding every socket.
          // Remove the listener and temporary JAR while the stream is live.
          if (!cleanup) void release();
          touch?.enable();
          yield frame;
        }
      } finally {
        touch?.close();
        socket.destroy();
      }
    } finally {
      await launcher.stop();
    }
  } finally {
    await release();
  }
}

async function* screenrecord(adb: Bridge, signal: AbortSignal) {
  // Stream to stdout only. Android limits the lifetime of a screenrecord
  // process, so restart on a normal expiry with a new independent keyframe.
  while (!signal.aborted) {
    const start = performance.now();
    const recorder = adb.start([
      'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', '4000000', '--time-limit', '120', '-',
    ], signal);
    try {
      for await (const frame of videoFrames(screenrecordPackets(recorder.output))) {
        signal.throwIfAborted();
        recorder.started();
        yield frame;
      }
    } finally {
      await recorder.stop();
    }
    if (performance.now() - start < 115000) break;
  }
}

export async function* androidPreview(
  target: Target, signal: AbortSignal, stillOnly = false, tools = system, bind?: BindPreviewTouch,
): AsyncGenerator<PreviewFrame> {
  signal.throwIfAborted();
  const env = toolEnvironment();
  const adb = bridge(target, env, tools);
  const server = stillOnly ? undefined : findServer();
  // Control is an opt-in feature of the pinned protocol. If accepting or
  // maintaining its socket fails, retry scrcpy once in video-only mode.
  if (bind) {
    const touch = new ScrcpyTouch(bind, signal);
    try {
      if (server?.version === '5.1') yield* scrcpy(adb, server, signal, touch);
    } catch { signal.throwIfAborted(); }
    finally { touch.close(); }
  }
  if (!stillOnly) {
    try {
      if (server) yield* scrcpy(adb, server, signal);
    } catch { signal.throwIfAborted(); }
    try {
      yield* screenrecord(adb, signal);
    } catch { signal.throwIfAborted(); }
  }
  // Older encoders and hosts without an H.264 decoder still get live
  // updates. Keep at most one screenshot in flight, without an Appium run.
  while (!signal.aborted) {
    const start = performance.now();
    const data = await adb.run(['exec-out', 'screencap', '-p'], signal);
    if (data.length < 45 || data.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
        data.toString('ascii', data.length - 8, data.length - 4) !== 'IEND') throw Error('INVALID_PNG');
    signal.throwIfAborted();
    yield { format: 'png', data };
    await sleep(Math.max(0, 150 - (performance.now() - start)), undefined, { signal });
  }
}
