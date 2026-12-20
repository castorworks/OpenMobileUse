import type { LaunchStep, StepDevice, View } from '../execution/step-model.js';
import { handleSystemDialog } from './dialog.js';
import { getLockState } from './lock.js';
import { ensureDeviceReady, recoverDevice } from './readiness.js';

// Bound to a single driver session. Never cache the methods across runs or
// expose them directly to a model. Writes go through the guarded executor.
export function deviceSkills(device: StepDevice) {
  const screen = device.screen;
  const launchApp = device.launch?.bind(device);
  const getForegroundApp = device.foregroundApp?.bind(device);
  return {
    ensureDeviceReady: (signal: AbortSignal, popup?: 'dismissPopup' | 'skipAd') => ensureDeviceReady(device, signal, false, popup),
    recoverDevice: (signal?: AbortSignal) => recoverDevice(device, signal),
    handleSystemDialog: (view: View, signal: AbortSignal) => handleSystemDialog(device, view, signal),
    getLockState: screen && (() => getLockState(screen)),
    wakeScreen: screen?.wakeScreen?.bind(screen),
    dismissLockScreen: screen?.dismissLockScreen?.bind(screen),
    goHome: device.goHome?.bind(device),
    goBack: device.back?.bind(device),
    launchApp,
    switchApp: launchApp && getForegroundApp && (async (
      step: LaunchStep, guard?: (target: string) => void, signal?: AbortSignal,
    ) => {
      const current = await getForegroundApp();
      signal?.throwIfAborted();
      if (current === step.app && !step.ability && !step.module) {
        guard?.(current);
        return current;
      }
      return launchApp(step, guard, signal);
    }),
    getForegroundApp,
    listInstalledApps: device.listApps?.bind(device),
    dismissKeyboard: device.dismissKeyboard?.bind(device),
  };
}

export type DeviceSkills = ReturnType<typeof deviceSkills>;
export type SkillName = keyof DeviceSkills;

export function availableSkills(skills: DeviceSkills) {
  return (Object.keys(skills) as SkillName[]).filter(name => typeof skills[name] === 'function');
}
