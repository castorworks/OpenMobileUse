import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConnectedTarget } from './drivers.js';
import { adbPath, androidToolEnvironment, hdcToolchain, run } from '../../host/toolchain.js';
import { distRoot } from '../../paths.js';

type Report = (state: 'active' | 'asleep') => void;
const interval = 4000;
const system = { run, spawn };

// The helper accepts a single byte per refresh. Never queue another byte
// until the previous one was acknowledged. EOF releases the remote process.
async function android(target: ConnectedTarget, signal: AbortSignal, report: Report, tools: typeof system) {
  const adb = adbPath();
  const env = androidToolEnvironment();
  const device = ['-s', target.id];
  const path = '/data/local/tmp/omu-awake-' + randomUUID() + '.dex';
  let removed = false;
  async function cleanup() {
    if (removed) return;
    await tools.run(adb, [...device, 'shell', 'rm', '-f', path], 2000, undefined, env);
    removed = true;
  }
  try {
    await tools.run(adb, [...device, 'push', join(distRoot, 'keep-awake.dex'), path], 5000, signal, env);
    await tools.run(adb, [...device, 'shell', 'chmod', '444', path], 2000, signal, env);
    signal.throwIfAborted();
    const child = tools.spawn(adb, [...device, 'shell', '-T', 'CLASSPATH=' + path, 'app_process', '/', 'KeepAwake'],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const stop = () => {
      if (child.killed || child.exitCode !== null || child.signalCode) return;
      child.stdin.end();
      child.kill();
    };
    child.on('error', () => child.stdout.destroy());
    child.stdin.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      while (!signal.aborted) {
        const deadline = setTimeout(stop, 5000);
        try {
          child.stdin.write(Buffer.from([1]));
          const { value } = await lines.next();
          if (value !== 'active' && value !== 'asleep') throw Error('ANTI_IDLE_UNAVAILABLE');
          report(value);
        } finally { clearTimeout(deadline); }
        await cleanup();
        await sleep(interval, undefined, { signal });
      }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      await closed;
    }
  } finally { await cleanup().catch(() => {}); }
}

export async function keepAwake(target: ConnectedTarget, signal: AbortSignal, report: Report, tools = system) {
  if (target.platform === 'android') return android(target, signal, report, tools);
  if (target.platform !== 'harmony') throw Error('ANTI_IDLE_UNAVAILABLE');
  const hdc = hdcToolchain().executable;
  const shell = (...args: string[]) => tools.run(hdc, ['-t', target.id, 'shell', ...args], 2500, signal);
  while (!signal.aborted) {
    // HDC resolves the address anew for each command, unlike the persistent
    // Android pipe. A TCP address can move to a different phone between scans.
    if (/^(tcp|network)$/i.test(target.connection ?? '') &&
        (!target.hardwareKey || await shell('param', 'get', 'const.product.serial') !== target.hardwareKey))
      throw Error('DEVICE_IDENTITY_CONFLICT');
    const dump = await shell('hidumper', '-s', 'PowerManagerService', '-a', '-s');
    const states = [...dump.matchAll(/^\s*Current State:\s*(\w+)/gm)];
    const state = states.length === 1 && states[0][1];
    if (state === 'SLEEP' || state === 'DOZE') report('asleep');
    else if (state === 'AWAKE' || state === 'DIM') {
      // Refresh only a lit display. Never send a toggle or an unlock gesture.
      signal.throwIfAborted();
      const result = await shell('power-shell', 'wakeup');
      if (!/WakeupDevice is called/i.test(result)) throw Error('ANTI_IDLE_UNAVAILABLE');
      report('active');
    } else throw Error('ANTI_IDLE_UNAVAILABLE');
    await sleep(interval, undefined, { signal });
  }
}
