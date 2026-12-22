import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { raceWithSignal } from '@langchain/core/runnables';
import { chatClient, modelInputBytes, type Decide, type ModelProfile } from './chat.js';

const model = 'UI-Venus-1.5-2B';
const install = join(homedir(), '.cache', 'openmobileuse', model + '-Q4_K_M');
const contextTokens = 4096;

// Do not pass provider credentials, tool configuration or llama.cpp server
// overrides to the local process. Only the service knows its per-launch key.
function environment(key: string) {
  const env: NodeJS.ProcessEnv = { LLAMA_API_KEY: key };
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LOCALAPPDATA|APPDATA|LANG)$/i.test(name))
      env[name] = value;
  }
  return env;
}

type Instance = { child: ChildProcess; ready: Promise<{ baseURL: string; key: string }> };

// The OS selects the loopback port. Only accept the announcement from this
// child's own pipe, never an existing server on a guessed or configured port.
function launch(directory: string, binary: string, weights: string, projector: string): Instance {
  const key = randomUUID();
  const child = spawn(binary, [
    '--host', '127.0.0.1', '--port', '0', '--offline', '--no-webui', '--no-slots',
    '--temp', '0', '--parallel', '1', '--timeout', '60', '--ctx-size', String(contextTokens),
    '--alias', model, '-m', weights, '--mmproj', projector,
  ], { cwd: directory, env: environment(key), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const ready = new Promise<{ baseURL: string; key: string }>((resolve, reject) => {
    const lines = createInterface({ input: child.stderr });
    const fail = () => {
      clearTimeout(timer);
      reject(Error('MODEL_LOCATOR_UNAVAILABLE'));
    };
    const timer = setTimeout(() => { child.kill(); fail(); }, 60_000);
    child.once('error', fail);
    child.once('close', fail);
    lines.on('line', function listening(line) {
      const port = /listening on http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\b/i.exec(line)?.[1];
      if (!port || Number(port) < 1 || Number(port) > 65535) return;
      clearTimeout(timer);
      lines.off('line', listening);
      resolve({ baseURL: 'http://127.0.0.1:' + port + '/v1', key });
    });
  });
  return { child, ready };
}

export async function installedUiVenus(directory = process.env.OMU_UI_VENUS_DIR ?? install) {
  if (!directory) return;
  const root = resolve(directory);
  const binary = join(root, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const weights = join(root, model + '.Q4_K_M.gguf');
  const projector = join(root, model + '.mmproj-Q8_0.gguf');
  const files = await Promise.all([binary, weights, projector].map(file => stat(file).catch(() => undefined)));
  if (!files.every(file => file?.isFile() && file.size)) return;

  let running: Instance | undefined;
  let idle: NodeJS.Timeout | undefined;
  let active = 0;
  function stop() {
    clearTimeout(idle);
    const child = running?.child;
    running = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      force.unref();
      child.once('close', () => clearTimeout(force));
    }
  }

  const locator: NonNullable<ModelProfile['localLocator']> = {
    id: model, allowsImages: true, locatorFormat: 'point-1000',
    createClient(signal) {
      const decide: Decide = async (messages, tools, deadline, count) => {
        signal.throwIfAborted();
        if (deadline <= Date.now()) throw Error('TIME_BUDGET');
        clearTimeout(idle);
        active++;
        try {
          if (!running) {
            const instance = launch(root, binary, weights, projector);
            instance.child.once('close', () => { if (running === instance) running = undefined; });
            running = instance;
          }
          const current = running;
          const timeout = AbortSignal.timeout(Math.max(0, Math.min(60_000, deadline - Date.now())));
          const endpoint = await raceWithSignal(current.ready, AbortSignal.any([timeout, signal]));
          if (current !== running || current.child.exitCode !== null || current.child.signalCode !== null)
            throw Error('MODEL_LOCATOR_UNAVAILABLE');
          const infer = chatClient({ ...endpoint, keyEnv: undefined, model, contextTokens, maxRetries: 0, requestTimeoutMs: 60_000 },
            fetch, undefined, signal, true);
          return await infer(messages, tools, deadline, count);
        } catch {
          signal.throwIfAborted();
          if (deadline <= Date.now()) throw Error('TIME_BUDGET');
          throw Error('MODEL_LOCATOR_UNAVAILABLE');
        } finally {
          if (--active === 0) idle = setTimeout(stop, 300_000).unref();
        }
      };
      decide.contextBytes = modelInputBytes(contextTokens);
      return decide;
    },
  };
  return { locator, stop };
}
