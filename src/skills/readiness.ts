import { setTimeout as sleep } from 'node:timers/promises';
import { readObservation } from '../execution/observation.js';
import { checkDeviceLock, screenAvailable, type StepDevice, type View } from '../execution/step-model.js';
import type { ScreenDriver, ScreenState } from './types.js';
import { handleSystemDialog } from './dialog.js';
import { checkScreenState, getLockState } from './lock.js';

// Recover a fresh, usable observation before a write. Never retry a dispatch.
export async function recoverDevice(device: StepDevice, signal?: AbortSignal): Promise<View> {
  const view = await readObservation(async () => {
    await checkDeviceLock(device);
    signal?.throwIfAborted();
    return device.snapshot();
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

export async function ensureDeviceReady(device: StepDevice, signal: AbortSignal): Promise<View> {
  signal.throwIfAborted();
  const screen = device.screen;
  let state: ScreenState | undefined;
  if (screen) {
    state = await getLockState(screen);
    signal.throwIfAborted();
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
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
  const view = await handleSystemDialog(device, await readObservation(() => device.snapshot(), signal), signal);
  screenAvailable(view);
  await checkDeviceLock(device, state);
  signal.throwIfAborted();
  return view;
}
