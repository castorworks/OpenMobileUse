import { createHash, randomUUID } from 'node:crypto';
import { connectionError } from '../../devices/doctor.js';
import { acknowledgePending, pending, withDevice, type Dispatch, type PendingDispatch } from '../../devices/session.js';
import { reason } from '../../execution/observation.js';
import { observationId, type View } from '../../execution/step-model.js';
import type { Target } from '../../devices/types.js';
import { clock, ServiceError, type RunData } from '../../storage/run-store.js';
import type { DriverSession, OwnedDriverSession, ServiceDrivers } from '../devices/drivers.js';
import type { DeviceRegistry } from '../devices/registry.js';
import { requireObservation } from './capture.js';
import { json, type ServicePrincipal } from './contracts.js';

type PendingRecord = PendingDispatch & { id: string; target: Target };
type FailedCleanup = {
  rows: Map<string, string>;
  untracked: boolean;
  running?: Promise<void>;
  retryAt: number;
  delay: number;
};
type Acknowledgement = {
  id: string; acknowledgedAt: string; outcome: 'applied' | 'not_applied' | 'accepted_current_state';
};
export type AcknowledgeInput = { observationId: string; outcome: Acknowledgement['outcome'] };

function pendingId(deviceId: string, alias: string, runId: string, sequence: number) {
  const hash = createHash('sha256').update(JSON.stringify([deviceId, alias, runId, sequence])).digest('hex');
  return hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-4' + hash.slice(13, 16) +
    '-8' + hash.slice(17, 20) + '-' + hash.slice(20, 32);
}

// Lock every known alias of the same physical phone. Pending actions belong
// to that phone even after its active USB or network transport changes.
export class RunSessions {
  private readonly idle = new Map<string, {
    id: string; viewer: AbortSignal; opened: DriverSession; detach(): void;
  }>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly failed = new Map<string, FailedCleanup>();

  constructor(
    private readonly db: RunData['db'],
    private readonly devices: DeviceRegistry,
    private readonly drivers: ServiceDrivers,
    private readonly defaultTimeoutMs: number,
    private readonly activeRun: (deviceId: string) => string | undefined,
  ) {}

  private pendingRecords(id: string): PendingRecord[] {
    const inflight = this.activeRun(id);
    return this.devices.routes(id).flatMap((route) => {
      const target = json<Target>(route.native);
      return pending(target).filter((entry) => entry.runId !== inflight).map((entry) => ({
        ...entry, id: pendingId(id, route.alias, entry.runId, entry.seq), target,
      }));
    });
  }

  hasPending(deviceId: string, runId?: string) {
    return this.pendingRecords(deviceId).some(action => runId === undefined || action.runId === runId);
  }

  listPendingActions(id: string) {
    this.devices.deviceRow(id);
    return this.pendingRecords(id).map((entry) => ({
      id: entry.id, deviceId: id, runId: entry.runId,
      sequence: entry.seq, action: entry.kind, dispatchedAt: entry.time,
    })).sort((a, b) => a.dispatchedAt.localeCompare(b.dispatchedAt) || a.id.localeCompare(b.id));
  }

  withLocks<T>(id: string, target: Target, runId: string, work: (dispatch: Dispatch) => Promise<T>) {
    const targets = this.devices.routes(id).map((route) => json<Target>(route.native))
      .filter((alias) => alias.id !== target.id)
      .concat(target)
      .sort((a, b) => a.id.localeCompare(b.id));
    const lock = (index: number, selected?: Dispatch): Promise<T> => {
      if (index === targets.length) return work(selected!);
      const alias = targets[index];
      return withDevice(alias, runId, (dispatch) =>
        lock(index + 1, alias.id === target.id ? dispatch : selected));
    };
    return lock(0);
  }

  async acknowledgeAction(
    deviceId: string, actionId: string,
    input: AcknowledgeInput,
    principal: ServicePrincipal,
  ) {
    this.devices.deviceRow(deviceId);
    const accepted = this.db.prepare(
      'SELECT observationId, body FROM service_acknowledgements WHERE id = ? AND deviceId = ?',
    ).get(actionId, deviceId);
    const recorded = accepted ? json<Acknowledgement>(String(accepted.body)) : undefined;
    if (recorded && (accepted?.observationId !== input.observationId || input.outcome !== recorded.outcome))
      throw new ServiceError(409, 'ACKNOWLEDGEMENT_CONFLICT');
    const found = this.pendingRecords(deviceId).find((entry) => entry.id === actionId);
    if (!found) {
      if (recorded) return recorded;
      throw new ServiceError(404, 'UNKNOWN_PENDING_ACTION');
    }
    const target = this.devices.transport(deviceId);
    if (!target.available) throw new ServiceError(409, connectionError(target));
    const leaseId = randomUUID();
    try {
      return await this.withLocks(deviceId, target, leaseId, async (dispatch) => {
        const exact = this.pendingRecords(deviceId).find((entry) => entry.id === actionId);
        if (!exact) {
          const previous = this.db.prepare(
            'SELECT observationId,body FROM service_acknowledgements WHERE id = ? AND deviceId = ?',
          ).get(actionId, deviceId);
          if (previous) {
            const value = json<Acknowledgement>(String(previous.body));
            if (value.outcome === input.outcome && previous.observationId === input.observationId) return value;
            throw new ServiceError(409, 'ACKNOWLEDGEMENT_CONFLICT');
          }
          throw new ServiceError(404, 'UNKNOWN_PENDING_ACTION');
        }
        if (recorded) {
          acknowledgePending(exact.target, exact.runId, exact.seq);
          return recorded;
        }
        const saved = requireObservation(this.db, input.observationId, deviceId, Date.parse(exact.time));
        const signal = AbortSignal.timeout(this.defaultTimeoutMs);
        await this.releaseIdle(deviceId);
        const opened = await this.drivers.open(target, dispatch, 'foreground', signal);
        try {
          this.rememberDriverSession(leaseId, deviceId, opened.owned);
          const live = await opened.device.snapshot();
          const captured = json<View>(saved.view);
          if (observationId(deviceId, live) !== observationId(deviceId, captured))
            throw new ServiceError(409, 'STALE_OBSERVATION');
          requireObservation(this.db, input.observationId, deviceId, Date.parse(exact.time));
        } finally {
          await this.closeDriverSession(leaseId, deviceId, opened);
        }
        return this.recordAcknowledgement(deviceId, exact, input.observationId, input.outcome, principal.subject);
      });
    } catch (error) {
      if (reason(error) === 'DEVICE_BUSY') throw new ServiceError(409, 'DEVICE_BUSY');
      throw error;
    }
  }

  private recordAcknowledgement(deviceId: string, action: PendingRecord, observationId: string,
    outcome: Acknowledgement['outcome'], subject: string) {
    const value = { id: action.id, acknowledgedAt: clock(), outcome };
    this.db.prepare(`
      INSERT OR IGNORE INTO service_acknowledgements(id,deviceId,principal,observationId,body)
      VALUES(?,?,?,?,?)
    `).run(action.id, deviceId, subject, observationId, JSON.stringify(value));
    acknowledgePending(action.target, action.runId, action.seq);
    return value;
  }

  reconcile(deviceId: string, owner: string, evidence: string, observedAt: number) {
    for (const action of this.pendingRecords(deviceId)) {
      if (Date.parse(action.time) < observedAt)
        this.recordAcknowledgement(deviceId, action, evidence, 'accepted_current_state', owner);
    }
  }

  rememberDriverSession(id: string, deviceId: string, owned?: OwnedDriverSession) {
    if (owned) {
      this.db.prepare('INSERT INTO service_owned_sessions(runId,deviceId,descriptor) VALUES(?,?,?)')
        .run(id, deviceId, JSON.stringify(owned));
    }
  }

  // Only keep a successful foreground session warm. No device lock or
  // dispatch permission survives the end of a run. The recovery row stays
  // in place until the driver has actually closed, even across a crash.
  keepIdle(id: string, deviceId: string, opened: DriverSession, viewer: AbortSignal) {
    const release = () => { void this.releaseIdle(deviceId).catch(() => {}); };
    const timer = setTimeout(release, 45_000);
    timer.unref();
    viewer.addEventListener('abort', release, { once: true });
    this.idle.set(deviceId, { id, opened, viewer, detach() {
      clearTimeout(timer);
      viewer.removeEventListener('abort', release);
    } });
  }

  async takeIdle(id: string, deviceId: string, dispatch: Dispatch, viewer?: AbortSignal) {
    const prior = this.idle.get(deviceId);
    if (!prior || prior.viewer !== viewer || viewer.aborted || !prior.opened.rebind) {
      await this.releaseIdle(deviceId);
      return;
    }
    const device = prior.opened.rebind(dispatch);
    this.db.prepare('UPDATE service_owned_sessions SET runId = ? WHERE runId = ? AND deviceId = ?')
      .run(id, prior.id, deviceId);
    prior.detach();
    this.idle.delete(deviceId);
    return { ...prior.opened, device };
  }

  private async releaseIdle(deviceId: string) {
    // The timer or viewer may have failed to close a session while this
    // operation was waiting for the physical device lock.
    if (this.devices.cleanupFailed.has(deviceId)) throw Error('DEVICE_SESSION_CLOSE_FAILED');
    const prior = this.idle.get(deviceId);
    if (!prior) return this.closing.get(deviceId);
    prior.detach();
    this.idle.delete(deviceId);
    const closing = this.closeDriverSession(prior.id, deviceId, prior.opened)
      .finally(() => this.closing.delete(deviceId));
    this.closing.set(deviceId, closing);
    await closing;
  }

  async closeIdle() {
    await Promise.allSettled([...this.closing.values(), ...Array.from(this.idle.keys(), id => this.releaseIdle(id)),
      ...Array.from(this.failed.values(), failure => failure.running)]);
  }

  async closeDriverSession(
    id: string, deviceId: string, opened: Awaited<ReturnType<ServiceDrivers['open']>>,
  ) {
    let disconnected = false;
    try { disconnected = this.devices.transport?.(deviceId)?.available === false; }
    catch { /* A missing route cannot prevent cleanup of an existing session. */ }
    try {
      await opened.close(disconnected);
      if (opened.owned) this.db.prepare('DELETE FROM service_owned_sessions WHERE runId = ? AND deviceId = ?').run(id, deviceId);
    } catch {
      // The DELETE reply can time out after Appium has already removed the
      // session. Reconcile the exact original descriptor, never the action.
      this.blockSession(id, deviceId, opened.owned && JSON.stringify(opened.owned));
      await this.recoverDevice(deviceId);
    }
  }

  private blockSession(id: string, deviceId: string, descriptor?: string) {
    this.devices.cleanupFailed.add(deviceId);
    const failure = this.failed.get(deviceId) ?? { rows: new Map<string, string>(), untracked: false, retryAt: 0, delay: 1000 };
    if (descriptor) failure.rows.set(id, descriptor);
    else failure.untracked = true;
    this.failed.set(deviceId, failure);
  }

  // The service's existing maintenance tick owns scheduling. Limit each
  // device to one cleanup at a time, including an explicit diagnosis.
  retryFailed() {
    if (!this.drivers.recover) return;
    const now = performance.now();
    for (const [deviceId, failure] of this.failed) {
      if (!failure.running && failure.rows.size && failure.retryAt <= now &&
          !this.closing.has(deviceId) && !this.activeRun(deviceId))
        void this.recoverDevice(deviceId).catch(() => {});
    }
  }

  async recoverDevice(deviceId: string) {
    if (!this.devices.cleanupFailed.has(deviceId)) return;
    const failure = this.failed.get(deviceId);
    if (failure && this.drivers.recover && failure.rows.size) {
      failure.running ??= this.recoverOwned(deviceId, failure).finally(() => {
        failure.running = undefined;
        failure.retryAt = performance.now() + failure.delay;
        failure.delay = Math.min(60_000, failure.delay * 2);
      });
      await failure.running;
    }
    if (this.devices.cleanupFailed.has(deviceId)) throw Error('DEVICE_SESSION_CLOSE_FAILED');
  }

  private async recoverOwned(deviceId: string, failure: FailedCleanup) {
    // Restrict retries to failed closes. The same table also holds healthy,
    // active and warm sessions, which must never be picked up by maintenance.
    const key = ' WHERE runId = ? AND deviceId = ? AND descriptor = ?';
    const current = this.db.prepare('SELECT 1 FROM service_owned_sessions' + key);
    const remove = this.db.prepare('DELETE FROM service_owned_sessions' + key);
    for (const [id, descriptor] of failure.rows) {
      if (!current.get(id, deviceId, descriptor)) continue;
      try {
        const owned = json<OwnedDriverSession>(descriptor);
        if (!owned?.endpoint || !owned.sessionId || !Array.isArray(owned.ports)) continue;
        await this.drivers.recover!(owned);
        if (remove.run(id, deviceId, descriptor).changes === 1) failure.rows.delete(id);
      } catch { /* Keep both the durable owner and the device block for the next attempt. */ }
    }
    if (failure.rows.size || failure.untracked) return;
    this.failed.delete(deviceId);
    this.devices.cleanupFailed.delete(deviceId);
  }

  // Recover only driver sessions this service owned. Replay durable
  // acknowledgements to clean up any markers left by an interrupted close.
  async recover() {
    const sessions = this.db.prepare('SELECT * FROM service_owned_sessions').all();
    for (const owner of sessions)
      this.blockSession(String(owner.runId), String(owner.deviceId), String(owner.descriptor));
    for (const deviceId of this.failed.keys()) await this.recoverDevice(deviceId).catch(() => {});
    const acknowledged = this.db.prepare('SELECT DISTINCT deviceId FROM service_acknowledgements').all();
    const audit = this.db.prepare('SELECT 1 FROM service_acknowledgements WHERE id = ? AND deviceId = ?');
    for (const { deviceId } of acknowledged) {
      for (const item of this.pendingRecords(String(deviceId))) {
        if (!audit.get(item.id, deviceId)) continue;
        await withDevice(item.target, randomUUID(), async () => {
          acknowledgePending(item.target, item.runId, item.seq);
        }).catch(() => {});
      }
    }
  }
}
