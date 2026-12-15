import { setTimeout as sleep } from 'node:timers/promises';
import type { StepDevice, View } from '../execution/step-model.js';

export function hasSystemDialog(view: View) {
  return ['com.android.permissioncontroller', 'com.google.android.permissioncontroller'].includes(view.app) ||
    view.controls.some(c => /Alert|Dialog|Sheet/.test(c.role));
}

// Some system overlays disappear after waking. Never guess a button, grant a
// permission or change a recorded action's target to get past a dialog.
export async function handleSystemDialog(device: StepDevice, initial: View, signal: AbortSignal) {
  let view = initial;
  for (let attempt = 0; attempt < 3 && hasSystemDialog(view); attempt++) {
    if (view.controls.some(c => c.secret || c.editable)) break;
    await sleep(250, undefined, { signal });
    view = await device.snapshot();
  }
  if (hasSystemDialog(view)) throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
  return view;
}
