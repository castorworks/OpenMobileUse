import { randomUUID } from 'node:crypto';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { nativeTapTarget } from '../../automation/recording/manual.js';
import { recordingList } from '../../execution/list-actions.js';
import { isAppIdentifier } from '../../execution/selectors.js';
import type { Target, View } from '../../devices/types.js';
import { reason } from '../../execution/observation.js';
import { screenAvailable } from '../../execution/step-model.js';
import { ServiceError } from '../../storage/run-store.js';
import type { RunSessions } from '../runs/sessions.js';
import type { ServiceDrivers } from './drivers.js';
import { checkLiveGeometry, type TouchChannel, type TouchInput } from './live-controls.js';
import { maxPasteBytes, typingKeys, validTypingText, type ClipboardCommand } from './live-preview.js';
import type { DeviceRegistry } from './registry.js';

type Recording = {
  conversationId: string;
  conversationETag: string;
  step?: RecordedStep;
};
type SkillContext = {
  inApp: string; screen: RecordedStep['screen']; tap?: RecordedStep; list?: string;
};
type Contact = {
  id: string;
  channel: TouchChannel;
  first: TouchInput;
  last: TouchInput;
  started: number;
  moved: boolean;
  releasing: boolean;
  sample?: View;
  finish(error?: Error): void;
  done: Promise<void>;
  cancel(): void;
};

// A pointer contact owns the same physical lock and crash journal as a step.
// It releases both on UP or CANCEL. There is no run, polling, or command
// replay between the mouse and the device socket.
export class NativeGestures {
  private readonly active = new Map<string, Contact>();
  private readonly transfers = new Map<string, { id: string; done: Promise<string | undefined> }>();
  private readonly restrictions = new Map<string, 'visual' | { blocked: string }>();
  private readonly sampling = new Set<string>();

  constructor(private readonly devices: DeviceRegistry, private readonly sessions: RunSessions,
    private readonly drivers: ServiceDrivers) {}

  owner(deviceId: string) { return this.active.get(deviceId)?.id ?? this.transfers.get(deviceId)?.id; }
  get busy() { return this.active.size > 0 || this.transfers.size > 0; }
  isBlocked(deviceId: string) {
    const restriction = this.restrictions.get(deviceId);
    return !!restriction && restriction !== 'visual';
  }

  screen(deviceId: string, blocked?: string, visualFallback = false) {
    if (blocked) {
      this.restrictions.set(deviceId, { blocked });
      this.active.get(deviceId)?.cancel();
    } else if (visualFallback) this.restrictions.set(deviceId, 'visual');
    else this.restrictions.delete(deviceId);
  }

  async close() {
    const contacts = [...this.active.values()];
    for (const c of contacts) c.cancel();
    await Promise.allSettled([...contacts, ...this.transfers.values()].map(c => c.done));
  }

  private available(deviceId: string, input: 'touch' | 'text') {
    if (this.owner(deviceId)) throw new ServiceError(409, 'DEVICE_BUSY');
    const restriction = this.restrictions.get(deviceId);
    if (restriction === 'visual') {
      // A verified visual screen can receive pointers but cannot identify a text field.
      if (input === 'text') throw new ServiceError(409, 'CLIPBOARD_UNAVAILABLE');
    } else if (restriction) throw new ServiceError(409, restriction.blocked);
    const device = this.devices.getDevice(deviceId);
    if (device.state !== 'available') throw new ServiceError(409, 'DEVICE_UNAVAILABLE');
    if (device.busy) throw new ServiceError(409, 'DEVICE_BUSY');
    if (device.needsReview) throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
  }

  async clipboard(deviceId: string, target: Target, channel: TouchChannel, input: ClipboardCommand) {
    this.available(deviceId, 'text');
    const send = channel.clipboard;
    if (!send) throw new ServiceError(409, 'CLIPBOARD_UNAVAILABLE');
    if (input.action === 'paste' && Buffer.byteLength(input.text) > maxPasteBytes)
      throw new ServiceError(422, 'CLIPBOARD_TOO_LARGE');
    if (input.action === 'type' && !validTypingText(input.text)) throw new ServiceError(422, 'INVALID_INPUT_TEXT');
    if (input.action === 'key' && !typingKeys.includes(input.key)) throw new ServiceError(422, 'INVALID_STEP');
    const id = randomUUID();
    const done = this.sessions.withLocks(deviceId, target, id, async dispatch => {
      const screen = await this.devices.screenState(deviceId);
      if (screen?.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
      if (screen?.power === 'asleep' || screen?.lock === 'swipe') throw Error('DEVICE_LOCKED');
      // COPY can return existing clipboard contents even if a lock screen
      // ignores the key. Do not transfer text without confirming unlock.
      if (screen?.lock !== 'unlocked') throw Error('CLIPBOARD_UNAVAILABLE');
      this.devices.assertRoute(deviceId, target);
      if (channel.signal.aborted) throw Error('STALE_OBSERVATION');
      if (this.sessions.hasPending(deviceId)) throw Error('PENDING_ACTION_REVIEW_REQUIRED');
      // Never put clipboard text into a step, run, recording or crash journal.
      // Copy with an empty clipboard may legitimately receive no reply.
      if (input.action === 'copy') {
        const text = await send({ action: 'copy' });
        if (channel.signal.aborted) throw Error('STALE_OBSERVATION');
        if (!text) throw Error('CLIPBOARD_EMPTY');
        return text;
      }
      const command = input.action === 'key' ? { action: input.action, key: input.key }
        : { action: input.action, text: input.text };
      await dispatch('input', () => send(command));
    }).catch(error => {
      throw new ServiceError(409, reason(error));
    }).finally(() => this.transfers.delete(deviceId));
    this.transfers.set(deviceId, { id, done });
    return done;
  }

  async event(deviceId: string, target: Target, channel: TouchChannel, input: TouchInput):
    Promise<Recording | { skillContext?: SkillContext; recordingError?: string } | undefined> {
    const active = this.active.get(deviceId);
    if (input.phase === 'down') {
      this.available(deviceId, 'touch');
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
    if (Math.hypot((input.x - first.x) * first.width, (input.y - first.y) * first.height) > 5) active.moved = true;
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
    if (input.phase !== 'up') return;
    active.finish();
    await active.done;
    if (first.recordSkill) {
      // Never wait for a device read on UP, and never use a sample that
      // completed after release (it may belong to the destination page).
      const view = active.sample;
      if (!view || !isAppIdentifier(view.app)) return;
      try {
        checkLiveGeometry(first, view);
        screenAvailable(view);
        const from = { x: first.x, y: first.y }, to = { x: input.x, y: input.y };
        const { inApp, screen } = recordStep(view, { action: 'tap', ...from });
        const tap = !active.moved ? nativeTapTarget(view, from) : undefined;
        const list = recordingList(view, active.moved
          ? { kind: 'swipe', from, to, duration: ms } : { kind: 'tap', point: from });
        return { skillContext: { inApp, screen, tap, list } };
      } catch (error) {
        return { recordingError: reason(error) };
      }
    }
    if (!first.conversationId || !first.conversationETag) return;
    const recording: Recording = { conversationId: first.conversationId, conversationETag: first.conversationETag };
    // Demonstrations capture taps and straight swipes. A stationary long
    // press or a drag back to the start must never be recorded as a tap.
    if ((!active.moved && ms >= 500) || ms > 10000 ||
        (active.moved && input.x === first.x && input.y === first.y)) return recording;
    const view = active.sample;
    if (!view || !isAppIdentifier(view.app)) return recording;
    try {
      checkLiveGeometry(first, view);
      screenAvailable(view);
      recording.step = recordStep(view, active.moved
        ? { action: 'swipe', fromX: first.x, fromY: first.y, toX: input.x, toY: input.y, durationMs: ms }
        : { action: 'tap', x: first.x, y: first.y });
    } catch { /* Skip the sample when the original page was unavailable. */ }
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
          // Only a sample completed at the origin can describe this touch.
          // Reading may outlive the contact, but must never delay its release.
          const sample = async () => {
            if (!this.drivers.touchView || this.sampling.has(deviceId) || ended || contact.releasing || contact.moved) return;
            this.sampling.add(deviceId);
            try {
              const view = await this.drivers.touchView(target, channel.signal);
              if (!ended && !contact.releasing && !contact.moved) contact.sample = view;
            } catch { /* A missing sample must not cancel or delay a live gesture. */ }
            finally { this.sampling.delete(deviceId); }
          };
          if (first.conversationId) void sample();
          try {
            const sent = channel.send(first);
            if (sent instanceof Promise) void sent.then(ready, () => contact.finish(Error('NATIVE_TOUCH_UNAVAILABLE')));
            else ready();
            if (first.recordSkill) setImmediate(sample);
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
