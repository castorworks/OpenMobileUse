import { Worker } from 'node:worker_threads';
import type { ScreenTextLine, ScreenTextRecognizer } from './text.js';

export type OcrFrame = { image: Uint8Array; width: number; height: number; singleLine?: boolean };
// Both the Tesseract thread and the RapidOCR subprocess own one request at
// a time. Retire the entire engine on cancellation to isolate late replies.
interface TextWorker {
  once(event: 'exit' | 'error', listener: () => void): void;
  on(event: 'message', listener: (lines: ScreenTextLine[] | null) => void): void;
  postMessage(frame: OcrFrame): void;
  ref(): void;
  unref(): void;
  terminate(): Promise<unknown>;
}
type Request = { frame: OcrFrame; resolve: (lines: ScreenTextLine[]) => void; reject: () => void };
type Slot = {
  worker?: TextWorker;
  current?: Request;
  idle?: NodeJS.Timeout;
  closing?: boolean;
};

function spawn() {
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    execArgv: [], stdout: true, stderr: true,
  });
  // Suppress native OCR diagnostics without keeping the worker's stdio
  // message port referenced after a one-shot CLI command has finished.
  worker.stdout.destroy();
  worker.stderr.destroy();
  return worker;
}

// A trilingual engine uses over 100 MB. Start workers only on demand and
// give each at most one frame so a cancelled read can be stopped in isolation.
export class ScreenTextPool {
  private readonly slots: Slot[] = [{}, {}];
  private readonly waiting = new Set<Request>();

  constructor(
    private readonly create: () => TextWorker = spawn,
    private readonly idleMs = 30_000,
    private readonly timeoutMs = 12_000,
  ) {}

  stop() {
    for (const job of this.waiting) job.reject();
    this.waiting.clear();
    for (const slot of this.slots) this.retire(slot);
  }

  readonly recognize: ScreenTextRecognizer = async (image, size, signal) => {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    let job: Request;
    const abort = () => {
      if (this.waiting.delete(job)) return job.reject();
      const slot = this.slots.find(s => s.current === job);
      if (slot) this.retire(slot);
    };
    try {
      return await new Promise<ScreenTextLine[]>((resolve, reject) => {
        job = {
          frame: { image, width: size.width, height: size.height, ...(size.singleLine && { singleLine: true }) },
          resolve, reject: () => reject(signal.aborted ? signal.reason : Error('SCREEN_TEXT_UNAVAILABLE')),
        };
        deadline.addEventListener('abort', abort, { once: true });
        this.waiting.add(job);
        this.dispatch();
      });
    } finally {
      deadline.removeEventListener('abort', abort);
    }
  };

  private dispatch() {
    while (this.waiting.size) {
      const slot = this.slots.find(s => !s.current && !s.closing && s.worker)
        ?? this.slots.find(s => !s.worker);
      if (!slot) return;
      clearTimeout(slot.idle);
      const job = this.waiting.values().next().value!;
      this.waiting.delete(job);
      try {
        slot.worker ??= this.start(slot);
        slot.current = job;
        slot.worker.ref();
        slot.worker.postMessage(job.frame);
      } catch {
        if (slot.worker) this.retire(slot);
        else job.reject();
      }
    }
  }

  private start(slot: Slot) {
    const worker = this.create();
    const retire = () => {
      if (slot.worker === worker) this.retire(slot);
    };
    worker.once('error', retire);
    worker.once('exit', retire);
    worker.on('message', (lines: ScreenTextLine[] | null) => {
      if (slot.worker !== worker || !slot.current) return;
      if (!lines) return retire();
      slot.current.resolve(lines);
      slot.current = undefined;
      worker.unref();
      slot.idle = setTimeout(retire, this.idleMs).unref();
      this.dispatch();
    });
    return worker;
  }

  private retire(slot: Slot) {
    if (!slot.worker || slot.closing) return;
    slot.closing = true;
    clearTimeout(slot.idle);
    slot.current?.reject();
    slot.current = undefined;
    // Keep this slot reserved until the previous engine has stopped.
    const release = () => {
      slot.worker = undefined;
      slot.closing = false;
      this.dispatch();
    };
    void slot.worker.terminate().then(release, release);
  }
}
