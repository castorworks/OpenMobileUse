import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectRoot } from '../../paths.js';
import { ScreenTextPool, type OcrFrame } from './pool.js';
import type { ScreenTextLine, ScreenTextRecognizer } from './text.js';

const python = join(projectRoot, 'runtime', 'iconlens', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3.11');
const runtime = join(projectRoot, 'runtime', 'rapidocr');
const script = fileURLToPath(new URL('./rapidocr_worker.py', import.meta.url));

export function rapidOcrAvailable() {
  return existsSync(python) && existsSync(script) && existsSync(join(runtime, 'packages', 'rapidocr', '__init__.py')) &&
    existsSync(join(runtime, 'models', 'PP-OCRv6_det_tiny.onnx')) && existsSync(join(runtime, 'models', 'PP-OCRv6_rec_small.onnx'));
}

// Reject the entire reply on a bad row. Silently dropping even a low-score
// duplicate could make a non-unique label look safe to tap.
export function decodeRapidText(json: string): ScreenTextLine[] {
  const rows = JSON.parse(json);
  if (!Array.isArray(rows)) throw Error('SCREEN_TEXT_UNAVAILABLE');
  return rows.map(row => {
    if (!Array.isArray(row) || row.length !== 4) throw Error('SCREEN_TEXT_UNAVAILABLE');
    const [text, confidence, x, y] = row;
    if (typeof text !== 'string' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
        !Number.isFinite(x) || x < 0 || x > 1 || !Number.isFinite(y) || y < 0 || y > 1)
      throw Error('SCREEN_TEXT_UNAVAILABLE');
    return { text, confidence, x, y };
  });
}

class RapidWorker extends EventEmitter {
  private readonly child = spawn(python, ['-I', '-B', '-u', script, runtime], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  private readonly closed: Promise<void>;
  private output = '';

  constructor() {
    super();
    const { child } = this;
    this.closed = new Promise(resolve => child.once('close', () => {
      resolve();
      this.emit('exit');
    }));
    const fail = () => this.emit('exit');
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.output += chunk;
      if (this.output.length > 1024 * 1024) return fail();
      if (!this.output.endsWith('\n')) return;
      const reply = this.output;
      this.output = '';
      let lines: ScreenTextLine[];
      try { lines = decodeRapidText(reply); }
      catch { return fail(); }
      this.emit('message', lines);
    });
  }

  postMessage({ image, width, height, singleLine }: OcrFrame) {
    this.child.stdin.write([image.byteLength, width, height, singleLine ? 1 : 0].join(' ') + '\n');
    this.child.stdin.write(image);
  }

  // The stdio pipes have their own event loop handles. Keep a one-shot CLI
  // alive during inference only. Closing the parent pipe also ends the worker.
  ref() {
    this.child.ref();
    for (const pipe of [this.child.stdin, this.child.stdout]) if (pipe instanceof Socket) pipe.ref();
  }

  unref() {
    this.child.unref();
    for (const pipe of [this.child.stdin, this.child.stdout]) if (pipe instanceof Socket) pipe.unref();
  }

  terminate() {
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    return this.closed;
  }
}

const pool = new ScreenTextPool(() => new RapidWorker());

export const recognizeRapidText: ScreenTextRecognizer = async (image, size, signal) => {
  signal.throwIfAborted();
  if (!rapidOcrAvailable()) throw Error('SCREEN_TEXT_UNAVAILABLE');
  return pool.recognize(image, size, signal);
};

export function stopRapidOcr() {
  pool.stop();
}
