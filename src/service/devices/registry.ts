import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectionError } from '../../devices/doctor.js';
import type { Platform, Target } from '../../devices/types.js';
import type { ScreenState } from '../../skills/types.js';
import { servicePlatforms, type DriverStatus, type ServiceDrivers } from './drivers.js';
import { active, clock, ServiceError, type RunData } from '../../storage/run-store.js';

function json<T>(value: string): T { return JSON.parse(value) as T; }

type DeviceRow = { id: string; platform: Platform; hardware?: string | null };
type RouteRow = {
  deviceId: string; platform: Platform; alias: string; native: string;
  present: number; conflict: number; seenAt: string;
};
function deviceConnection(target?: Target): 'usb' | 'network' | 'emulator' | 'unknown' {
  switch (target?.connection?.toLowerCase()) {
    case 'usb': return 'usb';
    case 'tcp':
    case 'network': return 'network';
    case 'emulator': return 'emulator';
    default: return 'unknown';
  }
}

function connectionPriority(target: Target) {
  const connection = deviceConnection(target);
  return connection === 'usb' ? 0 : connection === 'network' ? 1 : 2;
}

// All aliases for one physical device resolve to one stable id and one queue.
export class DeviceRegistry {
  private readonly db: RunData['db'];
  private readonly tx: RunData['transaction'];
  private readonly driverStatus = new Map<Platform, DriverStatus>();
  private readonly refreshing = new Map<Platform, Promise<void>>();
  private readonly nextDiscovery = new Map<Platform, number>();
  private readonly probing = new Map<string, Promise<ScreenState | undefined>>();
  private discovered = false;
  readonly cleanupFailed = new Set<string>();

  constructor(data: RunData, private readonly drivers: ServiceDrivers,
    private readonly needsReview: (id: string) => boolean) {
    this.db = data.db;
    this.tx = data.transaction.bind(data);
  }

  statuses() {
    return servicePlatforms.map(platform => this.driverStatus.get(platform) ??
      { platform, available: false, code: 'DISCOVERY_PENDING' });
  }

  get scanning() { return Promise.allSettled([...this.refreshing.values(), ...this.probing.values()]); }

  // A live gesture only needs to revalidate aliases for its own platform.
  // Coalesce concurrent refreshes so an older result cannot replace a newer route.
  async scan(only?: Platform) {
    const platforms = only ? [only] : servicePlatforms;
    await Promise.all(platforms.map(platform => {
      const pending = this.refreshing.get(platform);
      if (pending) return pending;
      const scan = this.discover(platform).finally(() => this.refreshing.delete(platform));
      this.refreshing.set(platform, scan);
      return scan;
    }));
    if (!only) this.discovered = true;
  }

  private async discover(platform: Platform) {
    const [targets, status] = await Promise.allSettled([
      this.drivers.discover(platform), this.drivers.status(platform),
    ]);
    this.tx(() => {
      this.driverStatus.set(platform, status.status === 'fulfilled' ? status.value :
        { platform, available: false, code: 'DRIVER_UNAVAILABLE' });
      this.db.prepare('UPDATE service_routes SET present = 0 WHERE platform = ?').run(platform);
      if (targets.status !== 'fulfilled') return;
      const usb = targets.value.filter((target) => target.available && deviceConnection(target) === 'usb');
      for (const target of targets.value.slice().sort((a, b) => connectionPriority(a) - connectionPriority(b))) {
        const prior = this.db.prepare(`
          SELECT r.deviceId,r.conflict,d.hardware FROM service_routes r
          JOIN service_devices d ON d.id=r.deviceId WHERE r.platform = ? AND r.alias = ?
        `).get(platform, target.id);
        const existing = prior?.deviceId as string | undefined;
        const match = target.hardwareKey ? this.db.prepare(
          'SELECT id FROM service_devices WHERE platform = ? AND hardware = ?',
        ).get(platform, target.hardwareKey)?.id as string | undefined : undefined;
        const id = existing ?? match ?? randomUUID();
        const unresolvedNetwork = deviceConnection(target) === 'network' &&
          (((prior?.conflict === 1 || prior?.hardware) && !target.hardwareKey) ||
            usb.some((other) => !target.hardwareKey || !other.hardwareKey));
        const identityChanged = !!target.hardwareKey && !!prior?.hardware && prior.hardware !== target.hardwareKey;
        const conflict = unresolvedNetwork || identityChanged || (!!existing && !!match && existing !== match);
        if (!existing && !match) {
          this.db.prepare('INSERT INTO service_devices (id,platform,hardware) VALUES (?,?,?)')
            .run(id, platform, target.hardwareKey ?? null);
        } else if (existing && !match && target.hardwareKey) {
          this.db.prepare('UPDATE service_devices SET hardware = COALESCE(hardware, ?) WHERE id = ?')
            .run(target.hardwareKey, id);
        }
        this.db.prepare(`
          INSERT INTO service_routes (deviceId,platform,alias,native,present,conflict,seenAt)
            VALUES (?,?,?,?,1,?,?)
          ON CONFLICT(platform,alias) DO UPDATE SET native=excluded.native,present=1,
            conflict=excluded.conflict,seenAt=excluded.seenAt
        `).run(id, platform, target.id, JSON.stringify(target), Number(conflict), clock());
      }
    });
  }

  // Only poll while a client is watching. Slow bridges continue independently
  // and publish their routes on completion. Explicit scans still await all.
  private async monitor() {
    const now = performance.now();
    const pending = [];
    for (const platform of servicePlatforms) {
      if (now < (this.nextDiscovery.get(platform) ?? 0)) continue;
      this.nextDiscovery.set(platform, now + (platform === 'ios' ? 5000 : 1500));
      const scan = this.scan(platform).catch(() => {});
      if (platform !== 'ios') pending.push(scan);
    }
    if (pending.length) await Promise.race([Promise.all(pending), sleep(600, undefined, { ref: false })]);
  }

  async screenState(id: string) {
    if (!this.drivers.screenState) return;
    const target = this.transport(id);
    if (!target.available || target.platform === 'ios') return;
    const pending = this.probing.get(id);
    if (pending) return pending;
    const hardwareKey = this.deviceRow(id).hardware ?? undefined;
    const probe = this.drivers.screenState({ ...target, hardwareKey }).then(screen => {
      this.assertRoute(id, target);
      return screen;
    }).catch(() => undefined).finally(() => this.probing.delete(id));
    this.probing.set(id, probe);
    return probe;
  }

  async listDevices(refresh = false, monitor = false) {
    if (refresh || !this.discovered) await this.scan();
    else if (monitor) await this.monitor();
    const rows = this.db.prepare('SELECT id FROM service_devices ORDER BY id').all();
    return rows.map(({ id }) => this.getDevice(String(id)));
  }

  deviceRow(id: string) {
    const row = this.db.prepare('SELECT * FROM service_devices WHERE id = ?').get(id);
    if (!row) throw new ServiceError(404, 'UNKNOWN_DEVICE');
    return row as unknown as DeviceRow;
  }

  routes(id: string) {
    return this.db.prepare('SELECT * FROM service_routes WHERE deviceId = ?').all(id)
      .map((row) => row as unknown as RouteRow)
      .sort((a, b) => b.present - a.present || a.conflict - b.conflict ||
        Number(json<Target>(b.native).available) - Number(json<Target>(a.native).available) ||
        connectionPriority(json<Target>(a.native)) - connectionPriority(json<Target>(b.native)) ||
        a.alias.localeCompare(b.alias));
  }

  getDevice(id: string) {
    const row = this.deviceRow(id);
    const route = this.routes(id)[0];
    const target = route ? json<Target>(route.native) : undefined;
    const driver = this.driverStatus.get(row.platform);
    let state: 'available' | 'offline' | 'unauthorized' | 'driver_unavailable' | 'conflict' = 'offline';
    let errorCode: string | undefined;
    if (route?.present && route.conflict) state = 'conflict';
    else if (route?.present && target && connectionError(target) === 'AUTHORIZATION_REQUIRED') state = 'unauthorized';
    else if (route?.present && target?.available && (driver?.available === false || this.cleanupFailed.has(id))) {
      state = 'driver_unavailable';
      errorCode = this.cleanupFailed.has(id) ? 'DEVICE_SESSION_CLOSE_FAILED' : driver?.code;
    } else if (route?.present && target?.available) state = 'available';
    return {
      id, platform: row.platform, name: target?.model.trim() || row.platform,
      state, connection: deviceConnection(target),
      busy: !!this.db.prepare(`SELECT 1 FROM service_runs WHERE deviceId = ? AND status IN ${active} LIMIT 1`).get(id),
      needsReview: this.needsReview(id),
      lastSeenAt: route?.seenAt,
      errorCode,
    };
  }

  assertRoute(id: string, target: Target) {
    const row = this.db.prepare(`SELECT present,conflict,native FROM service_routes
      WHERE deviceId=? AND platform=? AND alias=?`).get(id, target.platform, target.id);
    if (row?.conflict) throw Error('DEVICE_IDENTITY_CONFLICT');
    if (!row?.present || !json<Target>(String(row.native)).available) throw Error('DEVICE_UNAVAILABLE');
  }

  transport(id: string): Target {
    const platform = this.deviceRow(id).platform;
    const selected = this.routes(id)[0];
    const target = selected ? json<Target>(selected.native) : { id, platform, model: platform, available: false };
    return { ...target, available: target.available && selected?.present === 1 && !selected.conflict };
  }
}
