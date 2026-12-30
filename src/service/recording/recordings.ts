import { setTimeout as sleep } from 'node:timers/promises';
import { reason } from '../../execution/observation.js';
import { checkScreenState } from '../../skills/lock.js';
import { clock, ServiceError } from '../../storage/run-store.js';
import type { Target } from '../../devices/types.js';
import type { ServiceDrivers } from '../devices/drivers.js';
import type { DeviceRegistry } from '../devices/registry.js';
import type { ServicePrincipal } from '../runs/contracts.js';
import type { RunSessions } from '../runs/sessions.js';
import { captureItem, gracefulStop } from './capture.js';
import { ffmpeg } from '../devices/recording-encoder.js';
import { recordingSettings } from './options.js';
import { requiresSession, withPlayer, type Player } from './playback.js';
import type { RecordingStore } from './store.js';
import type { RecordingOptions, ScreenRecording } from './types.js';

type Session = {
  taskSession: boolean;
  route?: 'wechatChannels';
  value: ScreenRecording;
  owner: string;
  exclusive: boolean;
  cancel: AbortController;
  ready: Promise<void>;
  done: Promise<void>;
};

function failure(error: unknown) {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') return 'RECORDING_DISK_FULL';
  if ((error as NodeJS.ErrnoException)?.syscall) return 'RECORDING_WRITE_FAILED';
  const code = reason(error);
  return /^(?:RECORDING_|WECHAT_|STALE_OBSERVATION|SENSITIVE_OR_BLOCKED_SCREEN|OBSERVATION_|DEVICE_|ACTION_|PENDING_ACTION_|LOCK_STATE_|FORBIDDEN|UNAUTHORIZED|APPIUM_|WDA_)/.test(code)
    ? code : 'RECORDING_FAILED';
}

export class ScreenRecordings {
  private readonly sessions = new Map<string, Session>();

  constructor(readonly store: RecordingStore, private readonly devices: DeviceRegistry,
    private readonly drivers: ServiceDrivers, private readonly locks: RunSessions,
    private readonly authorize: (principal: ServicePrincipal, deviceId: string) => void,
    private readonly available: (deviceId: string, runId?: string) => void) {}

  get busy() { return this.sessions.size > 0; }
  active(deviceId: string) { return this.sessions.has(deviceId); }
  lease(deviceId: string) {
    const session = this.sessions.get(deviceId);
    return session?.exclusive ? session.value.id : undefined;
  }

  checkOwner(deviceId: string, owner?: string) {
    const session = this.sessions.get(deviceId);
    if (session && owner !== undefined && session.owner !== owner) throw new ServiceError(409, 'DEVICE_BUSY');
  }

  start(principal: ServicePrincipal, deviceId: string, options: RecordingOptions, key: string, runId?: string,
    route?: 'wechatChannels') {
    this.authorize(principal, deviceId);
    const target = this.devices.transport(deviceId);
    const settings = recordingSettings(options, target.platform);
    const prior = this.store.prior(principal.subject, key, deviceId, options.audio && !settings.audio
      ? { ...settings, audio: true } : settings);
    if (prior) return { value: prior, created: false };
    if (settings.autoCrop && !settings.detectLoop) {
      try { ffmpeg(); } catch { throw new ServiceError(422, 'RECORDING_FFMPEG_UNAVAILABLE'); }
    }
    if (!this.drivers.recordScreen) throw new ServiceError(422, 'RECORDING_UNSUPPORTED');
    if (!target.available) throw new ServiceError(409, 'DEVICE_UNAVAILABLE');
    if (this.sessions.has(deviceId)) throw new ServiceError(409, 'RECORDING_BUSY');
    this.available(deviceId, runId);
    const value = this.store.create(deviceId, principal.subject, key, settings);
    if (options.audio && !settings.audio) value.audioFallback = 'RECORDING_AUDIO_UNAVAILABLE';
    let resolve!: () => void;
    const ready = new Promise<void>(done => { resolve = done; });
    const taskSession = !!runId && options.startPolicy === 'before_task' && settings.mode === 'timed';
    const session: Session = {
      value, route, taskSession, owner: principal.subject, exclusive: !taskSession && requiresSession(value, target),
      cancel: new AbortController(), ready, done: Promise.resolve(),
    };
    this.sessions.set(deviceId, session);
    session.done = this.record(session, principal, target, resolve).finally(() => {
      this.sessions.delete(deviceId);
      resolve();
    });
    void session.done.catch(() => console.warn('RECORDING_SAVE_FAILED', value.id));
    return { value: { ...value }, created: true };
  }

  async startForRun(principal: ServicePrincipal, deviceId: string, options: RecordingOptions,
    runId: string, signal: AbortSignal, route?: 'wechatChannels') {
    signal.throwIfAborted();
    const { value } = this.start(principal, deviceId, options, 'run:' + runId, runId, route);
    const session = this.sessions.get(deviceId);
    if (session?.value.id === value.id) {
      signal.addEventListener('abort', () => {
        if (session.taskSession) this.finish(session, 'manual');
        else session.cancel.abort(Error('RECORDING_CANCELLED'));
      }, { once: true });
      await session.ready;
    }
    if (options.startPolicy !== 'before_task') signal.throwIfAborted();
    return this.store.get(value.id, principal.subject);
  }

  async stop(value: ScreenRecording) {
    const session = this.sessions.get(value.deviceId);
    if (session?.value.id === value.id) {
      this.finish(session, 'manual');
      await session.done;
    }
    return this.store.get(value.id);
  }

  private finish(session: Session, stopReason: 'manual' | 'duration') {
    if (session.cancel.signal.aborted || session.value.stopReason) return;
    session.value.status = 'stopping';
    session.value.stopReason = stopReason;
    session.cancel.abort(gracefulStop);
    try { this.store.save(session.value); }
    catch { console.warn('RECORDING_SAVE_FAILED', session.value.id); }
  }

  private async record(session: Session, principal: ServicePrincipal, target: Target, ready: () => void) {
    const { value, cancel } = session;
    const { deviceId } = value;
    const { signal } = cancel;
    const authorized = () => this.authorize(principal, deviceId);
    const verify = () => {
      authorized();
      this.devices.assertRoute(deviceId, target);
    };
    const watch = setInterval(() => {
      try { authorized(); } catch (error) { cancel.abort(error); }
    }, 1000);
    const lockWatch = this.drivers.screenState && target.platform !== 'ios' && setInterval(() => {
      if (signal.aborted || value.status === 'reconnecting' || value.status === 'processing') return;
      void this.devices.screenState(deviceId).then(state => {
        if (state) checkScreenState(state);
      }).catch(error => cancel.abort(error));
    }, 5000);
    let deadline: NodeJS.Timeout | undefined;
    const started = () => {
      signal.throwIfAborted();
      verify();
      if (!value.startedAt) {
        value.startedAt = clock();
        deadline = setTimeout(() => this.finish(session, 'duration'), value.durationSeconds * 1000);
      }
      value.status = 'recording';
      this.store.save(value);
      ready();
    };
    try {
      let duration: number | undefined;
      try {
        duration = await this.capture(session, target, verify, authorized, started);
      } catch (error) {
        if (signal.aborted || value.startedAt || value.cleanupError || !value.allowSilent || !value.audio ||
            failure(error) !== 'RECORDING_AUDIO_UNAVAILABLE') throw error;
        await this.store.discard(value);
        verify();
        value.audio = false;
        value.audioFallback = 'RECORDING_AUDIO_UNAVAILABLE';
        this.store.save(value);
        duration = await this.capture(session, target, verify, authorized, started);
      }
      if (value.parts) {
        authorized();
        if (!value.startedAt || !value.parts.length) throw Error('RECORDING_NOT_READY');
        if (value.stopReason === 'duration' && value.mode !== 'timed') throw Error('RECORDING_END_UNVERIFIED');
        this.store.complete(value);
      } else if (duration) await this.store.publish(value, duration, authorized);
      else throw Error('RECORDING_NOT_READY');
    } catch (error) {
      const code = signal.reason === gracefulStop && !value.startedAt ? 'RECORDING_STOPPED_BEFORE_START'
        : failure(signal.aborted && signal.reason !== gracefulStop ? signal.reason : error);
      cancel.abort(error);
      await this.store.discard(value);
      if (signal.reason === gracefulStop && value.stopReason === 'manual' && value.parts?.length && error === gracefulStop)
        this.store.complete(value);
      else this.store.fail(value, code);
    } finally {
      clearInterval(watch);
      if (lockWatch) clearInterval(lockWatch);
      clearTimeout(deadline);
    }
  }

  private async capture(session: Session, target: Target, verify: () => void, authorized: () => void, started: () => void) {
    const { value, cancel } = session;
    const { deviceId } = value;
    const { signal } = cancel;
    let liveKey: string | undefined, liveApp: string | undefined;
    for (;;) {
      signal.throwIfAborted();
      const attempt = new AbortController();
      const active = AbortSignal.any([signal, attempt.signal]);
      const timeout = setTimeout(() => attempt.abort(Error('RECORDING_START_TIMEOUT')),
        session.route ? 150000 : target.platform === 'ios' ? 120000 : session.exclusive || target.platform === 'harmony' ? 60000 : 20000);
      let routeWatch: NodeJS.Timeout | undefined;
      try {
        await this.devices.scan(target.platform);
        verify();
        if (this.drivers.screenState && target.platform !== 'ios') {
          const screen = await this.devices.screenState(deviceId);
          if (!screen || screen.lock === 'unknown' || screen.power === 'unknown') throw Error('LOCK_STATE_UNAVAILABLE');
          checkScreenState(screen);
        }
        verify();
        active.throwIfAborted();
        routeWatch = setInterval(() => {
          try { this.devices.assertRoute(deviceId, target); }
          catch (error) {
            attempt.abort(value.mode === 'live' && reason(error) === 'DEVICE_UNAVAILABLE'
              ? Error('RECORDING_DISCONNECTED') : error);
          }
        }, 1000);
        let singleDuration: number | undefined;
        // A timed task already owns the foreground driver (including WDA on iOS).
        // Re-acquiring that lock for the encoder would deadlock the task.
        const capture = async (player?: Player) => {
          if (value.mode === 'live' && player) {
            if (liveApp && (!liveKey || player.app() !== liveApp || player.identity() !== liveKey))
              throw Error('RECORDING_RECONNECT_UNVERIFIED');
            liveApp = player.app();
            liveKey = player.identity();
          }
          for (let i = 0; i < (value.count ?? 1); i++) {
            active.throwIfAborted();
            if (i) await player!.next(false, value.fromStart);
            const item = await captureItem(value, target, this.drivers, this.store, active, player,
              () => { clearTimeout(timeout); started(); }, authorized, error => attempt.abort(error));
            singleDuration = item.duration;
            if (!item.verified) return;
            if (value.mode === 'live') value.stopReason = 'liveEnded';
            else {
              value.completedVideos = i + 1;
              if (i + 1 === value.count) value.stopReason = 'videoEnded';
            }
            this.store.save(value);
          }
        };
        if (session.taskSession) await capture();
        else await withPlayer(value, target, active, this.drivers, this.locks, verify, capture, session.route);
        return singleDuration;
      } catch (error) {
        if (signal.aborted && signal.reason !== gracefulStop) throw signal.reason;
        const cause = attempt.signal.aborted ? attempt.signal.reason : error;
        if (signal.aborted || value.cleanupError || !liveApp || (value.reconnects ?? 0) >= (value.reconnectAttempts ?? 0) ||
            !['RECORDING_DISCONNECTED', 'DEVICE_UNAVAILABLE', 'RECORDING_START_TIMEOUT'].includes(reason(cause))) throw cause;
        await this.store.discard(value);
        value.status = 'reconnecting';
        value.reconnects = (value.reconnects ?? 0) + 1;
        this.store.save(value);
      } finally {
        clearInterval(routeWatch);
        clearTimeout(timeout);
        attempt.abort();
      }
      await sleep(Math.min(8000, 1000 * 2 ** (value.reconnects! - 1)), undefined, { signal })
        .catch(error => { throw signal.reason ?? error; });
    }
  }

  async close() {
    for (const session of this.sessions.values()) session.cancel.abort(Error('RECORDING_INTERRUPTED'));
    await Promise.allSettled(Array.from(this.sessions.values(), session => session.done));
  }
}
