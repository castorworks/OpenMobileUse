import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { run } from '../../host/toolchain.js';
import type { BindPreviewTouch, PreviewTouch } from './live-preview.js';

const remote = 'localabstract:uitest_socket';
const moduleName = 'com.ohos.devicetest.hypiumApiHelper';
type Gesture = { api: 'touchDown' | 'touchMove' | 'touchUp'; args: { x: number; y: number } };

// HDC needs an explicit local port. Let the OS avoid occupied or reserved
// ranges, then verify the actual mapping again once HDC is listening.
async function loopbackPort() {
  const server = createServer(socket => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw Error('NATIVE_TOUCH_UNAVAILABLE');
  return address.port;
}

// The SDK's UiTest channel accepts one JSON request at a time. Unlike the
// SDK's automatic UI client, never try to restart a daemon on an RPC timeout.
async function gestures(port: number, signal: AbortSignal, bind: BindPreviewTouch) {
  const socket = createConnection({ host: '127.0.0.1', port });
  socket.setNoDelay(true);
  socket.setTimeout(2000, () => socket.destroy());
  const queue: Gesture[] = [];
  const releases = new Map<Gesture, { resolve(): void; reject(error: Error): void }>();
  let width = 0, height = 0, enabled = false, busy = false, closing = false;
  let held: PreviewTouch | undefined;
  let pressed: Gesture['args'] | undefined;

  function write(request: Gesture) {
    socket.write(JSON.stringify({ module: moduleName, method: 'Gestures', params: request }));
    pressed = request.api === 'touchUp' ? undefined : request.args;
    busy = true;
    socket.setTimeout(2000);
    releases.get(request)?.resolve();
    releases.delete(request);
  }

  function release() {
    queue.length = 0;
    for (const item of releases.values()) item.reject(Error('NATIVE_TOUCH_UNAVAILABLE'));
    releases.clear();
    held = undefined;
    if (socket.writable && pressed) write({ api: 'touchUp', args: pressed });
  }

  function close() {
    if (closing) return;
    closing = true;
    try {
      // Unbinding may synchronously send CANCEL for the active gesture.
      if (enabled) bind(undefined);
    } finally {
      enabled = false;
      release();
      socket.destroySoon();
    }
  }

  function send(event: PreviewTouch) {
    if (closing && enabled && event.phase === 'cancel') return release();
    if (closing || !enabled || !socket.writable || socket.writableNeedDrain || queue.length >= 8) {
      close();
      throw Error('NATIVE_TOUCH_UNAVAILABLE');
    }
    const { phase, x, y, width: w, height: h } = event;
    if (phase === 'cancel' && !held) return;
    if ((phase === 'down' ? held : !held) || !['down', 'move', 'up', 'cancel'].includes(phase) ||
        ![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
        ![w, h].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) throw Error('INVALID_STEP');
    const rotated = (w > h) !== (width > height);
    const [screenW, screenH] = rotated ? [height, width] : [width, height];
    if (Math.abs(w * screenH / (h * screenW) - 1) > 0.025 ||
        (held && (held.width !== w || held.height !== h))) throw Error('STALE_OBSERVATION');
    const point = phase === 'cancel' && held ? held : event;
    const request: Gesture = {
      api: phase === 'down' ? 'touchDown' : phase === 'move' ? 'touchMove' : 'touchUp',
      args: { x: Math.round(point.x * (screenW - 1)), y: Math.round(point.y * (screenH - 1)) },
    };
    held = request.api === 'touchUp' ? undefined : event;
    if (!busy) write(request);
    else if (phase === 'move' && queue.at(-1)?.api === 'touchMove') queue[queue.length - 1] = request;
    else {
      queue.push(request);
      if (request.api === 'touchUp') return new Promise<void>((resolve, reject) => {
        releases.set(request, { resolve, reject });
      });
    }
  }

  signal.addEventListener('abort', close, { once: true });
  try {
    await once(socket, 'connect', { signal });
    signal.throwIfAborted();
    // An HDC forward accepts TCP even if no remote agent is listening.
    socket.write(JSON.stringify({ module: moduleName, method: 'callHypiumApi',
      params: { api: 'Driver.getDisplaySize', this: 'Driver#0', args: [] } }));
    let buffer = '';
    for await (const chunk of socket) {
      signal.throwIfAborted();
      buffer += chunk.toString('utf8');
      if (buffer.length > 8192) return;
      let response;
      try { response = enabled && buffer.trim() === 'OK' ? true : JSON.parse(buffer); }
      catch { continue; } // A reply can span multiple TCP reads.
      if (!response || response.exception) return;
      buffer = '';
      socket.setTimeout(0); // Idle gestures and static pictures have no deadline.
      if (!enabled) {
        const point = response.result;
        if (!point || ![point.x, point.y].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) return;
        width = point.x;
        height = point.y;
        enabled = true;
        bind(send);
      } else {
        busy = false;
        const next = queue.shift();
        if (next) write(next);
      }
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

// Run the SDK-selected local socket agent under a private name. HOScrcpy's
// default installation manages a shared /data/local/tmp/agent.so and may
// stop unrelated UiTest processes, so we never let it install that file.
export async function hosTouch(
  hdc: string, id: string, directory: string, session: string, execute: typeof run,
  signal: AbortSignal, bind: BindPreviewTouch,
) {
  const token = session.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/.test(token)) return;
  const video = 'libomu_' + token + '.z.so';
  const agent = 'libomu_touch_' + token + '.z.so';
  const file = join(directory, 'touch.so');
  const path = '/data/local/tmp/' + agent;
  const port = await loopbackPort();
  const local = 'tcp:' + port;
  const command = (...args: string[]) => execute(hdc, ['-t', id, ...args], 2500);
  const mappings = async () => (await execute(hdc, ['fport', 'ls'], 2500))
    .split('\n').map(line => line.trim().split(/\s+/));
  const ownsMapping = async () => (await mappings()).some(([target, from, to, direction]) =>
    target === id && from === local && to === remote && direction === '[Forward]');
  const daemons = async () => (await command('shell', 'ps -ef | grep singleness'))
    .split('\n').filter(line => /\buitest\s+start-daemon\s+singleness\b/.test(line) && !line.includes('grep'));
  const ours = (line: string, name: string) => line.split(/\s+--extension-name\s+/)[1]?.split(/\s+/)[0] === name;
  const agentPid = (processes: string[]) => {
    const pid = processes.find(line => ours(line, agent))?.trim().split(/\s+/)[1];
    if (pid && /^[1-9]\d{1,8}$/.test(pid)) return pid;
  };
  let pid: string | undefined;
  const stop = async () => {
    // UiTest can ignore TERM. Recheck the unique extension and its PID
    // immediately before killing it, even if startup was interrupted.
    const current = agentPid(await daemons());
    if (current && (!pid || pid === current)) await command('shell', 'kill', '-9', current);
  };
  const unforward = async () => {
    if (await ownsMapping()) await command('fport', 'rm', local, remote);
  };

  // The Java bridge publishes this file only for authorized viewers and
  // only after the SDK finishes extracting a supported agent.
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() && info.size > 0) break;
    if (i >= 20) return;
    await sleep(100, undefined, { signal });
  }
  const current = await daemons();
  if (current.length !== 1 || !ours(current[0], video)) return;
  const list = await mappings();
  if (list.some(([target, from, to]) => from === local ||
      (target === id && (to === remote || to === 'tcp:8012')))) return;
  signal.throwIfAborted();
  let started = false, forwarded = false;
  try {
    await command('file', 'send', file, path);
    signal.throwIfAborted();
    started = true;
    await command('shell', '/system/bin/uitest', 'start-daemon', 'singleness', '--extension-name', agent, '&');
    signal.throwIfAborted();
    const running = await daemons();
    pid = agentPid(running);
    if (!pid || running.length !== 2 || !running.some(line => ours(line, video))) return;
    signal.throwIfAborted();
    if (!/\bOK\b/i.test(await command('fport', local, remote))) return;
    forwarded = true;
    if (!await ownsMapping()) return;
    signal.throwIfAborted();
    await gestures(port, signal, bind);
  } finally {
    await Promise.allSettled([
      ...(forwarded ? [unforward()] : []),
      ...(started ? [stop()] : []),
      command('shell', 'rm', '-f', path),
    ]);
  }
}
