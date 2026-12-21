import { isTargetUnavailable, isTransientObservation, reason } from '../../execution/observation.js';
import { setTimeout as sleep } from 'node:timers/promises';

export type Page = 'home' | 'connected' | 'preferences' | 'bluetooth' | 'other';
export interface Screen {
  page: Page;
  bluetooth?: boolean;
  marker?: string;
  entries?: { key: string; label: string; allowed: boolean }[];
  layoutKey?: string;
}
export type Move = 'openSettings' | 'forward' | 'back' | 'tap';
export interface Device {
  observe(): Promise<Screen>;
  move(action: Move, from: Screen, entryKey?: string): Promise<void>;
  close(): Promise<void>;
}

export async function waitForPage(
  device: Device,
  match: (s: Screen) => boolean,
  timeout: number,
  expected: string,
) {
  const end = Date.now() + timeout;
  let lastPage: Page | undefined;
  for (;;) {
    try {
      const screen = await device.observe();
      if (match(screen)) return screen;
      lastPage = screen.page;
    } catch (e) {
      const code = reason(e);
      if (!isTransientObservation(code) || Date.now() >= end) throw e;
    }
    const remaining = end - Date.now();
    if (remaining <= 0)
      throw new Error(`PAGE_NOT_OBSERVED: expected ${expected}, saw ${lastPage ?? 'unknown'}`);
    await sleep(Math.min(200, remaining));
  }
}

export async function route(device: Device, dest: 'home' | 'bluetooth', timeout: number) {
  const settings = () => waitForPage(device, (s) => s.page !== 'other', timeout, 'Settings');
  let s = await settings();
  const seen = new Set<Page>();
  let rejections = 0;
  while (s.page !== dest) {
    if (seen.has(s.page)) throw new Error(`UNSUPPORTED_ROUTE: ${s.page} to ${dest}`);
    const previous = s.page;
    try {
      await device.move(dest === 'home' ? 'back' : 'forward', s);
    } catch (e) {
      const code = reason(e);
      rejections++;
      if (rejections >= 3 || (!isTransientObservation(code) && !isTargetUnavailable(code))) throw e;
      await sleep(200);
      s = await settings();
      continue;
    }
    rejections = 0;
    seen.add(previous);
    s = await waitForPage(device, (x) => x.page !== previous && x.page !== 'other', timeout, dest);
  }
  return s;
}
export function readBluetooth(s: Screen) {
  if (s.page !== 'bluetooth' || typeof s.bluetooth !== 'boolean')
    throw new Error('BLUETOOTH_STATE_UNREADABLE');
  return s.bluetooth;
}

export async function prepareBluetooth(device: Device) {
  await device.move('openSettings', { page: 'other' });
  await route(device, 'home', 5000);
  const baseline = await route(device, 'bluetooth', 5000);
  readBluetooth(baseline);
  await route(device, 'home', 5000);
  return baseline;
}
