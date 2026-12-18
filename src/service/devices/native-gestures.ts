import { randomUUID } from 'node:crypto';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import type { Target, View } from '../../devices/types.js';
import { reason } from '../../execution/observation.js';
import { screenAvailable } from '../../execution/step-model.js';
import { ServiceError } from '../../storage/run-store.js';
import type { RunSessions } from '../runs/sessions.js';
import type { ServiceDrivers } from './drivers.js';
import { checkLiveGeometry, type TouchChannel, type TouchInput } from './live-controls.js';
import type { DeviceRegistry } from './registry.js';

type Recording = {
  conversationId: string;
  conversationETag: string;
  step?: RecordedStep;
};
type Contact = {
  id: string;
  channel: TouchChannel;
  first: TouchInput;
  last: TouchInput;
  started: number;
  moved: boolean;
  releasing: boolean;
  view?: Promise<View | undefined>;
  finish(error?: Error): void;
  done: Promise<void>;
  cancel(): void;
};

// A pointer contact owns the same physical lock and crash journal as a step.
// It releases both on UP or CANCEL. There is no run, polling, or command
// replay between the mouse and the device socket.
export class NativeGestures {
  private readonly active = new Map<string, Contact>();
  private readonly blocked = new Map<string, string>();

  constructor(private readonly devices: DeviceRegistry, private readonly sessions: RunSessions,
    private readonly drivers: ServiceDrivers) {}

  owner(deviceId: string) { return this.active.get(deviceId)?.id; }
  get busy() { return this.active.size > 0; }

  screen(deviceId: string, blocked?: string) {
    if (blocked) {
      this.blocked.set(deviceId, blocked);
      this.active.get(deviceId)?.cancel();
    } else this.blocked.delete(deviceId);
  }

  async close() {
    const contacts = [...this.active.values()];
    for (const c of contacts) c.cancel();
    await Promise.allSettled(contacts.map(c => c.done));
  }

  async event(deviceId: string, target: Target, channel: TouchChannel, input: TouchInput): Promise<Recording | undefined> {
    const active = this.active.get(deviceId);
    if (input.phase === 'down') {
      if (active) throw new ServiceError(409, 'DEVICE_BUSY');
      const blocked = this.blocked.get(deviceId);
      if (blocked) throw new ServiceError(409, blocked);
      const device = this.devices.getDevice(deviceId);
      if (device.state !== 'available') throw new ServiceError(409, 'DEVICE_UNAVAILABLE');
      if (device.busy) throw new ServiceError(409, 'DEVICE_BUSY');
      if (device.needsReview) throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
      await this.down(deviceId, target, channel, input);
      return;
    }
    if (!active || active.releasing || active.channel !== channel || active.first.gestureId !== input.gestureId)
      throw new ServiceError(409, 'STALE_OBSERVATION');
    const { first } = active;
    if (input.phase === 'cancel' || input.width !== first.width || input.height !== first.height) {
      active.cancel();
      await active.done;
      if (input.phase !== 'cancel') throw new ServiceError(409, 'STALE_OBSERVATION');
      return;
    }
    const ms = Math.max(1, Math.round(performance.now() - active.started));
    active.releasing = input.phase === 'up';
    try {
      const sent = channel.send(input);
      if (sent instanceof Promise) await sent;
    } catch {
      if (active.releasing) {
        // Only a driver that still has a held pointer will act on CANCEL.
        // Preserve the journal even if the best-effort release succeeds.
        try { await channel.send({ ...active.last, phase: 'cancel' }); } catch {}
        active.finish(Error('NATIVE_TOUCH_UNAVAILABLE'));
      } else active.cancel();
      await active.done;
      throw new ServiceError(409, 'NATIVE_TOUCH_UNAVAILABLE');
    }
    active.last = input;
    if (Math.hypot((input.x - first.x) * first.width, (input.y - first.y) * first.height) > 5) active.moved = true;
    if (input.phase !== 'up') return;
    active.finish();
    await active.done;
    if (!first.conversationId || !first.conversationETag) return;
    const recording: Recording = { conversationId: first.conversationId, conversationETag: first.conversationETag };
    // Current scripts support taps and straight swipes. A stationary long
    // press or a drag back to the start must never become a tap on replay.
    if ((!active.moved && ms >= 500) || ms > 10000 ||
        (active.moved && input.x === first.x && input.y === first.y)) return recording;
    const view = await active.view;
    if (!view) return recording;
    try {
      checkLiveGeometry(input, view);
      screenAvailable(view);
      recording.step = recordStep(view, active.moved
        ? { action: 'swipe', fromX: first.x, fromY: first.y, toX: input.x, toY: input.y, durationMs: ms }
        : { action: 'tap', x: first.x, y: first.y });
    } catch { /* Never invent replay guards if the original page was unavailable. */ }
    return recording;
  }

  private down(deviceId: string, target: Target, channel: TouchChannel, first: TouchInput) {
    const id = randomUUID();
    return new Promise<void>((ready, reject) => {
      const contact: Contact = {
        id, channel, first, last: first, started: performance.now(), moved: false, releasing: false,
        finish: () => {}, cancel: () => {}, done: Promise.resolve(),
      };
      this.active.set(deviceId, contact);
      contact.done = this.sessions.withLocks(deviceId, target, id, async dispatch => {
        this.devices.assertRoute(deviceId, target);
        if (channel.signal.aborted) throw Error('NATIVE_TOUCH_UNAVAILABLE');
        if (this.sessions.hasPending(deviceId)) throw Error('PENDING_ACTION_REVIEW_REQUIRED');
        await dispatch('touch', () => new Promise<void>((resolve, fail) => {
          let ended = false;
          const timer = setTimeout(() => contact.cancel(), 30_000);
          timer.unref();
          contact.finish = error => {
            if (ended) return;
            ended = true;
            clearTimeout(timer);
            channel.signal.removeEventListener('abort', contact.cancel);
            if (error) fail(error);
            else resolve();
          };
          contact.cancel = () => {
            if (ended || contact.releasing) return;
            contact.releasing = true;
            try {
              const sent = channel.send({ ...contact.last, phase: 'cancel' });
              if (sent instanceof Promise) void sent.then(() => contact.finish(), () => contact.finish(Error('NATIVE_TOUCH_UNAVAILABLE')));
              else contact.finish();
            } catch { contact.finish(Error('NATIVE_TOUCH_UNAVAILABLE')); }
          };
          channel.signal.addEventListener('abort', contact.cancel, { once: true });
          if (first.conversationId) {
            contact.view = this.drivers.touchView?.(target, channel.signal).catch(() => undefined);
          }
          try {
            const sent = channel.send(first);
            if (sent instanceof Promise) void sent.then(ready, () => contact.finish(Error('NATIVE_TOUCH_UNAVAILABLE')));
            else ready();
          } catch {
            contact.cancel();
            reject(new ServiceError(409, 'NATIVE_TOUCH_UNAVAILABLE'));
          }
        }));
      }).catch(error => {
        throw new ServiceError(409, reason(error));
      }).finally(() => this.active.delete(deviceId));
      // A transport failure may end the gesture after DOWN was acknowledged.
      // The journal survives an uncertain release and blocks the next input.
      void contact.done.catch(reject);
    });
  }
}
