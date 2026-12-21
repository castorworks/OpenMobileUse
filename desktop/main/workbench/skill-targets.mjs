import { Worker } from 'node:worker_threads';
import { pngSize } from '../../../dist/perception/capture.js';

// Bound retained pictures and CPU independently of the touch transport.
// A burst can skip expensive OCR or keep the original point, never lose a step.
export class SkillTargets {
  queue = [];

  identify(bytes, point) {
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > 8 * 1024 * 1024 ||
        ![point?.x, point?.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return;
    const { width, height } = pngSize(Buffer.from(bytes));
    if (width * height > 4_000_000 || this.queue.length >= 8) return;
    clearTimeout(this.idle);
    return new Promise(resolve => {
      this.queue.push({ bytes, width, height, point, resolve, ocr: !this.queue.length });
      if (this.queue.length === 1) this.dispatch();
    });
  }

  dispatch() {
    const job = this.queue[0];
    if (!job) {
      this.idle = setTimeout(() => this.close(), 30_000);
      this.idle.unref();
      return;
    }
    try {
      if (!this.worker) {
        const worker = this.worker = new Worker(new URL('./skill-target-worker.mjs', import.meta.url), { execArgv: [] });
        worker.on('message', step => {
          if (worker !== this.worker) return;
          clearTimeout(this.deadline);
          this.queue.shift().resolve(step);
          this.dispatch();
        });
        const failed = () => { if (worker === this.worker) this.close(); };
        worker.on('error', failed);
        worker.on('exit', failed);
        worker.unref();
      }
      this.deadline = setTimeout(() => this.close(), 5000);
      const { resolve, ...input } = job;
      this.worker.postMessage(input, [input.bytes]);
    } catch {
      this.close();
    }
  }

  close() {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    void this.worker?.terminate();
    this.worker = undefined;
    for (const job of this.queue.splice(0)) job.resolve();
  }
}
