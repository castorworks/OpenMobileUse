import { reason } from '../../execution/observation.js';
import { terminal, type RunRow, type RunStore } from '../../storage/run-store.js';

type Worker = { id: string; controller: AbortController; done: Promise<void> };
type Hooks = {
  authorized(row: RunRow): boolean;
  cancel(id: string): void;
  fail(row: RunRow, reason: string): void;
  process(row: RunRow, controller: AbortController): Promise<void>;
};

// Reserve one worker per physical device, including the time spent discovering
// a transport. RunStore.claim separately grants permission to open that device.
export class RunScheduler {
  private readonly workers = new Map<string, Worker>();
  private stopped = false;

  constructor(private readonly store: RunStore, private readonly hooks: Hooks) {}

  current(deviceId: string) { return this.workers.get(deviceId)?.id; }
  get busy() { return this.workers.size > 0; }

  abort(deviceId: string, id: string) {
    const worker = this.workers.get(deviceId);
    if (worker?.id === id) worker.controller.abort(Error('CANCELLED'));
  }

  async drain() {
    this.stopped = true;
    const workers = [...this.workers.values()];
    for (const { id, controller } of workers) {
      if (!controller.signal.aborted) this.hooks.cancel(id);
      controller.abort(Error('CANCELLED'));
    }
    await Promise.allSettled(workers.map(worker => worker.done));
  }

  schedule() {
    if (this.stopped) return;
    for (const worker of this.workers.values()) {
      if (worker.controller.signal.aborted) continue;
      const run = this.store.runRow(worker.id);
      if (!terminal(run.status) && !this.hooks.authorized(run)) this.hooks.cancel(worker.id);
    }
    for (const { id, deviceId, queueUntil } of this.store.queued()) {
      if (queueUntil !== null && queueUntil <= Date.now()) {
        this.hooks.fail(this.store.runRow(id), 'QUEUE_TIMEOUT');
        this.abort(deviceId, id);
        continue;
      }
      if (this.workers.has(deviceId)) continue;
      const controller = new AbortController();
      const done = Promise.resolve().then(() => this.hooks.process(this.store.runRow(id), controller))
        .catch(error => {
          const current = this.store.runRow(id);
          if (!terminal(current.status)) this.hooks.fail(current, reason(error));
        }).finally(() => {
          this.workers.delete(deviceId);
          this.schedule();
        });
      this.workers.set(deviceId, { id, controller, done });
    }
  }
}
