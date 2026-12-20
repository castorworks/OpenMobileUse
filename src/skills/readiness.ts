import { setTimeout as sleep } from 'node:timers/promises';
import { readObservation, reason } from '../execution/observation.js';
import { checkDeviceLock, screenAvailable, type StepDevice, type View } from '../execution/step-model.js';
import { lockScreen } from '../execution/guards.js';
import type { Platform } from '../devices/types.js';
import type { ScreenDriver, ScreenState } from './types.js';
import { handleSystemDialog } from './dialog.js';
import { checkScreenState, getLockState } from './lock.js';

// This boundary is strictly before dispatch. A lock reported by a driver
// during or after a write must never enter this recovery path.
export async function checkTaskLock(device: StepDevice, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    await checkDeviceLock(device);
  } catch (error) {
    signal?.throwIfAborted();
    if (reason(error) !== 'DEVICE_LOCKED' || !device.resumeScreen) throw error;
    return device.resumeScreen();
  }
}

// Recover a fresh, usable observation before a write. Never retry a dispatch.
export async function recoverDevice(device: StepDevice, signal?: AbortSignal): Promise<View> {
  const view = await readObservation(async () => {
    const restored = await checkTaskLock(device, signal);
    signal?.throwIfAborted();
    return restored ?? device.snapshot();
  }, signal);
  screenAvailable(view);
  return view;
}

// Retry observations only. A successful input receipt does not prove that the
// lock screen was dismissed and a second gesture could hit the foreground app.
async function observeTransition(screen: ScreenDriver, signal: AbortSignal, afterSwipe: boolean) {
  const deadline = performance.now() + 4000;
  do {
    await sleep(200, undefined, { signal });
    const state = await getLockState(screen);
    signal.throwIfAborted();
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (state.power === 'awake' && (state.lock === 'unlocked' ||
        (!afterSwipe && state.lock === 'swipe'))) return state;
  } while (performance.now() < deadline);
  throw Error('DEVICE_LOCKED');
}

export async function ensureDeviceReady(device: StepDevice, signal: AbortSignal, recovering = false,
  popup?: 'dismissPopup' | 'skipAd'): Promise<View> {
  signal.throwIfAborted();
  const screen = device.screen;
  let state: ScreenState | undefined;
  if (screen) {
    state = await getLockState(screen);
    signal.throwIfAborted();
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (recovering && (state.power === 'unknown' || state.lock === 'unknown' ||
        (state.lock === 'swipe' && !screen.dismissLockScreen))) throw Error('DEVICE_LOCKED');
    if (state.power === 'asleep' && screen.wakeScreen) {
      await screen.wakeScreen(signal);
      state = await observeTransition(screen, signal, false);
    }
    if (state.power === 'awake' && state.lock === 'swipe' && screen.dismissLockScreen) {
      await screen.dismissLockScreen(signal);
      state = await observeTransition(screen, signal, true);
    }
    checkScreenState(state);
  }
  // Even a confirmed unlock can reveal a sensitive screen or a system dialog.
  const initial = await readObservation(() => device.snapshot(), signal);
  const view = popup ? initial : await handleSystemDialog(device, initial, signal);
  screenAvailable(view);
  await checkDeviceLock(device, state);
  signal.throwIfAborted();
  return view;
}

// Scope the capability to this task and signal. Keep the underlying driver
// as the receiver, including for the lock driver's own screen observations.
export function activeTaskDevice<T extends StepDevice>(device: T, platform: Platform, signal: AbortSignal,
  onReady?: (view: View) => void): T {
  const screen = device.screen;
  if (platform === 'ios' || !screen || (!screen.wakeScreen && !screen.dismissLockScreen)) return device;
  const resumeScreen = async () => {
    const view = await ensureDeviceReady(device, signal, true);
    onReady?.(view);
    return view;
  };
  const snapshot = async () => {
    signal.throwIfAborted();
    let view: View | undefined;
    try { view = await device.snapshot(); }
    catch (error) { if (reason(error) !== 'DEVICE_LOCKED') throw error; }
    if (view && !lockScreen(view)) return view;
    await resumeScreen();
    // A screenshot or OCR capture may contain the lock screen. Invalidate
    // that observation even if the same application was revealed underneath.
    throw Error('STALE_OBSERVATION');
  };
  return new Proxy(device, {
    get(target, key) {
      if (key === 'resumeScreen') return resumeScreen;
      if (key === 'snapshot') return snapshot;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
