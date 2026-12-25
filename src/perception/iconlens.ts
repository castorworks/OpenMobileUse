import { spawn } from 'node:child_process';
import { projectRoot } from '../paths.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pngSize } from './capture.js';

type Icon = { name: string; confidence: number; bbox: number[]; x: number; y: number };
type Scan = { iconStatus: 'ok' | 'disabled' | 'unavailable' | 'busy'; icons: Icon[] };

export function useBundledIconLens(env: NodeJS.ProcessEnv = process.env, project = projectRoot) {
  const root = join(project, 'runtime', 'iconlens');
  env.OMU_ICONLENS_PYTHON ??= join(root, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3.11');
  env.OMU_ICONLENS_MODEL_DIR ??= join(root, 'models');
}

export function decodeIcons(json: string, { width, height }: ReturnType<typeof pngSize>): Icon[] {
  const [w, h, rows] = JSON.parse(json);
  if (width !== w || height !== h || !Array.isArray(rows)) throw Error('INVALID_ICON_FRAME');
  const icons: Icon[] = [];
  for (const [name, confidence, bbox] of rows) {
    if (typeof name !== 'string' || !name.trim() || name.length > 96 ||
        !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
        !Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) continue;
    const [l, t, r, b] = bbox;
    if (l < 0 || t < 0 || r > w || b > h || l >= r || t >= b) continue;
    icons.push({ name, confidence, bbox, x: (l + r) / (2 * w), y: (t + b) / (2 * h) });
  }
  return icons.sort((a, b) => b.confidence - a.confidence).slice(0, 64);
}

function startWorker(python: string) {
  const path = fileURLToPath(new URL('./iconlens_worker.py', import.meta.url));
  const child = spawn(python, ['-I', '-B', '-u', path], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let idle: NodeJS.Timeout | undefined;
  let pending: ((line?: string) => void) | undefined;
  let output = '';
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(idle);
    if (worker?.child === child) worker = undefined;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    pending?.();
  }
  child.once('error', stop);
  child.once('exit', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (output.length > 512 * 1024 || !pending) return stop();
    if (output.endsWith('\n')) pending(output);
  });
  return {
    child, stop,
    // A concurrent device can continue with native controls and OCR instead of
    // queuing a stale screenshot or loading another copy of the model.
    async scan(image: Buffer, signal: AbortSignal): Promise<Scan> {
      if (pending) return { iconStatus: 'busy', icons: [] };
      clearTimeout(idle);
      const line = await new Promise<string | undefined>(resolve => {
        const timer = setTimeout(stop, 15_000);
        signal.addEventListener('abort', stop, { once: true });
        pending = value => {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
          pending = undefined;
          output = '';
          resolve(value);
        };
        child.stdin.write(image.length + '\n');
        child.stdin.write(image);
      });
      signal.throwIfAborted();
      if (line) {
        idle = setTimeout(stop, 60_000);
        try { return { iconStatus: 'ok', icons: decodeIcons(line, pngSize(image)) }; }
        catch { stop(); }
      }
      return { iconStatus: 'unavailable', icons: [] };
    },
  };
}

let worker: ReturnType<typeof startWorker> | undefined;

export function stopIconLens() {
  worker?.stop();
}

export async function scanIcons(image: Buffer, signal: AbortSignal): Promise<Scan> {
  signal.throwIfAborted();
  const python = process.env.OMU_ICONLENS_PYTHON;
  if (!python) return { iconStatus: 'disabled', icons: [] };
  try {
    worker ??= startWorker(python);
    return await worker.scan(image, signal);
  } catch {
    signal.throwIfAborted();
    return { iconStatus: 'unavailable', icons: [] };
  }
}
