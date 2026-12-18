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
    await Promise.allSettled([...this.closing.values(), ...Array.from(this.idle.keys(), id => this.releaseIdle(id))]);
  }

  async closeDriverSession(
    id: string, deviceId: string, opened: Awaited<ReturnType<ServiceDrivers['open']>>,
  ) {
    try {
      await opened.close();
      if (opened.owned) this.db.prepare('DELETE FROM service_owned_sessions WHERE runId = ?').run(id);
    } catch {
      this.devices.cleanupFailed.add(deviceId);
      throw Error('DEVICE_SESSION_CLOSE_FAILED');
    }
  }

  // Recover only driver sessions this service owned. Replay durable
  // acknowledgements to clean up any markers left by an interrupted close.
  async recover() {
    const sessions = this.db.prepare('SELECT * FROM service_owned_sessions').all();
    for (const owner of sessions) {
      try {
        if (!this.drivers.recover) throw Error('DRIVER_RECOVERY_UNAVAILABLE');
        await this.drivers.recover(json<OwnedDriverSession>(String(owner.descriptor)));
        this.db.prepare('DELETE FROM service_owned_sessions WHERE runId = ?').run(String(owner.runId));
      } catch {
        this.devices.cleanupFailed.add(String(owner.deviceId));
      }
    }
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
