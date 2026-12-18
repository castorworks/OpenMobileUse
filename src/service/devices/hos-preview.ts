import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../host/toolchain.js';
import { hosToolchain } from './hos-toolchain.js';
import { hosTouch } from './hos-touch.js';
import type { BindPreviewTouch } from './live-preview.js';
import { scrcpyPackets, videoFrames } from './preview-h264.js';

const system = { spawn, run, hosToolchain };
const active = new Map<string, { signal: AbortSignal; closed: Promise<void> }>();

// The SDK starts a single device-side extension. Do not replace another
// viewer's extension while it is streaming or still shutting down.
function hasForward(list: string, id: string) {
  return list.split('\n').some(line => {
    const [device, , remote] = line.trim().split(/\s+/);
    return device === id && ['localabstract:scrcpy_grpc_socket', 'localabstract:uitest_socket', 'tcp:8012'].includes(remote);
  });
}

function javaEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMP|TEMP|TMPDIR|LANG|LC_ALL|OHOS_HDC_SERVER_PORT)$/i.test(key)));
}

export async function* hosPreview(id: string, signal: AbortSignal, tools = system, bind?: BindPreviewTouch) {
  signal.throwIfAborted();
  const sdk = tools.hosToolchain();
  if (!sdk || !/^[\w\[][\w.:\[\]-]{0,127}$/.test(id)) return;
  const previous = active.get(id);
  if (previous?.signal.aborted) await previous.closed;
  signal.throwIfAborted();
  if (active.has(id)) return;
  let release!: () => void;
  active.set(id, { signal, closed: new Promise<void>(resolve => { release = resolve; }) });
  let directory: string | undefined;
  try {
    const forwards = await tools.run(sdk.hdc, ['fport', 'ls'], 2500, signal);
    signal.throwIfAborted();
    if (hasForward(forwards, id)) return;
    // The SDK extracts its native extensions to java.io.tmpdir, including
    // optional pieces it never uses in a video-only session.
    directory = await mkdtemp(join(tmpdir(), 'omu-hos-'));
    signal.throwIfAborted();
    // The port is on the phone. The SDK allocates and releases its own
    // loopback forwarding on the host, including on newer Unix socket devices.
    const args = ['-Djava.io.tmpdir=' + directory, ...sdk.args, id, sdk.hdc, String(randomInt(49152, 65536))];
    const session = bind && randomUUID();
    if (session) args.push(session);
    const control = new AbortController();
    let touch: Promise<void> | undefined;
    const child = tools.spawn(sdk.executable, args, {
      env: javaEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    child.stdin.on('error', () => {}); // Java may exit before we close stdin.
    child.once('error', () => child.stdout.destroy());
    // Let the SDK remove its own forwards. Killing Java first skips its
    // cleanup on Windows. Closing stdin also works if this service crashes.
    const stop = () => {
      control.abort();
      child.stdin.end();
      child.stdout.destroy();
    };
    child.once('close', () => control.abort());
    signal.addEventListener('abort', stop, { once: true });
    const startup = setTimeout(stop, 18_000);
    try {
      // A negotiated but static display can wait indefinitely for a change.
      const packets = scrcpyPackets(child.stdout, () => clearTimeout(startup));
      for await (const frame of videoFrames(packets)) {
        signal.throwIfAborted();
        clearTimeout(startup);
        // The video ready callback does not imply control readiness. Start
        // negotiating touch only once this viewer has a decodable picture.
        if (session && bind) touch ??= hosTouch(
          sdk.hdc, id, directory, session, tools.run, control.signal, bind,
        ).catch(() => {}); // A failed control channel must not interrupt video.
        yield frame;
      }
    } finally {
      clearTimeout(startup);
      signal.removeEventListener('abort', stop);
      stop();
      const force = setTimeout(() => child.kill('SIGKILL'), 6000);
      try { await Promise.all([closed, touch]); }
      finally { clearTimeout(force); }
    }
  } finally {
    active.delete(id);
    release();
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
