import type { DatabaseSync } from 'node:sqlite';
import type { Platform } from '../../devices/types.js';
import { ServiceError } from '../../storage/run-store.js';
import type { DeviceRegistry } from './registry.js';
import type { ServiceDrivers } from './drivers.js';

type Mode = 'inherit' | 'on' | 'off';
type Session = { alias: string; controller: AbortController; status: 'starting' | 'active' | 'asleep' | 'error' };

// The service owns this policy independently of any preview, run or desktop
// connection. Scope '*' is the default. Missing device rows inherit it.
export class AntiIdle {
  private readonly policies = new Map<string, boolean>();
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Set<Promise<void>>();
  private timer?: NodeJS.Timeout;
  private closing = false;

  constructor(private readonly db: DatabaseSync, private readonly devices: DeviceRegistry,
    private readonly drivers: ServiceDrivers) {
    for (const row of db.prepare('SELECT scope,enabled FROM service_anti_idle').all())
      this.policies.set(String(row.scope), row.enabled === 1);
  }

  private enabled(id: string) { return this.policies.get(id) ?? this.policies.get('*') ?? false; }

  private rows() {
    return this.db.prepare('SELECT id,platform FROM service_devices').all() as { id: string; platform: Platform }[];
  }

  settings(allowed: (id: string) => boolean) {
    return {
      enabled: this.enabled('*'),
      devices: this.rows().filter(({ id }) => allowed(id)).map(({ id, platform }) => ({
        id, mode: !this.policies.has(id) ? 'inherit' : this.enabled(id) ? 'on' : 'off',
        status: platform === 'ios' ? 'unsupported' : !this.enabled(id) ? 'off' :
          this.sessions.get(id)?.status ?? (this.devices.transport(id).available ? 'starting' : 'offline'),
      })),
    };
  }

  set(mode: Mode, deviceId?: string) {
    if (this.closing) throw new ServiceError(503, 'SERVICE_DRAINING');
    if (deviceId && this.devices.deviceRow(deviceId).platform === 'ios')
      throw new ServiceError(422, 'ANTI_IDLE_UNAVAILABLE');
    const key = deviceId ?? '*';
    if (mode === 'inherit') {
      if (!deviceId) throw new ServiceError(400, 'INVALID_REQUEST');
      this.db.prepare('DELETE FROM service_anti_idle WHERE scope=?').run(key);
      this.policies.delete(key);
    } else {
      this.db.prepare('INSERT OR REPLACE INTO service_anti_idle (scope,enabled) VALUES (?,?)').run(key, Number(mode === 'on'));
      this.policies.set(key, mode === 'on');
    }
    for (const id of this.sessions.keys()) if (!this.enabled(id)) this.stop(id);
    this.schedule();
    this.refresh();
  }

  start() {
    this.sync();
    this.schedule();
  }

  private schedule() {
    // Only discover supported platforms with an active policy. Also covers
    // phones that first connect after the global default was enabled.
    if (![...this.policies.values()].includes(true)) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (!this.timer) {
      this.timer = setInterval(() => this.refresh(), 10_000);
      this.timer.unref();
    }
  }

  private refresh() {
    const global = this.enabled('*');
    if (!this.timer || this.closing) return;
    const platforms = global ? new Set<Platform>(['android', 'harmony']) :
      new Set(this.rows().filter(row => this.enabled(row.id)).map(row => row.platform));
    for (const platform of platforms) {
      const scan = this.devices.scan(platform).then(() => this.sync(platform))
        .catch(() => { for (const row of this.rows()) if (row.platform === platform) this.stop(row.id); })
        .finally(() => this.pending.delete(scan));
      this.pending.add(scan);
    }
  }

  private stop(id: string) {
    this.sessions.get(id)?.controller.abort();
    this.sessions.delete(id);
  }

  private sync(only?: Platform) {
    if (this.closing) return;
    for (const { id, platform } of this.rows()) {
      if ((only && platform !== only) || platform === 'ios' || !this.enabled(id)) continue;
      const target = this.devices.transport(id);
      const current = this.sessions.get(id);
      if (target.available && current?.alias === target.id && current.status !== 'error') continue;
      this.stop(id);
      if (!target.available) continue;
      const controller = new AbortController();
      const session: Session = { controller, alias: target.id, status: 'starting' };
      this.sessions.set(id, session);
      const run = async () => {
        const hardwareKey = this.devices.deviceRow(id).hardware ?? undefined;
        if (!hardwareKey && /^(tcp|network)$/i.test(target.connection ?? '')) throw Error('DEVICE_IDENTITY_CONFLICT');
        await this.drivers.keepAwake?.({ ...target, hardwareKey }, controller.signal, state => { session.status = state; });
      };
      const work = run().catch(() => {}).finally(() => {
        if (!controller.signal.aborted) session.status = 'error';
        this.pending.delete(work);
      });
      this.pending.add(work);
    }
  }

  async close() {
    this.closing = true;
    clearInterval(this.timer);
    for (const id of this.sessions.keys()) this.stop(id);
    await Promise.allSettled(this.pending);
  }
}
