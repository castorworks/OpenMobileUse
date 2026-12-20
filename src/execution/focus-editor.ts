import type { EditorTarget, StepDevice, View } from '../devices/types.js';
import { executeStep } from './executor.js';
import { guardObservation, screenAvailable } from './guards.js';

export async function focusEditor(device: StepDevice, identity: string, view: View,
  expected: Pick<EditorTarget, 'window' | 'id'> & Partial<Pick<EditorTarget, 'point'>>, signal: AbortSignal) {
  if (!device.focusedInput?.locate) throw Error('KEYBOARD_UNAVAILABLE');
  const current = await device.focusedInput.locate(view, signal);
  if (!current || current.window !== expected.window || current.id !== expected.id ||
      (expected.point && (current.point.x !== expected.point.x || current.point.y !== expected.point.y)))
    throw Error('STALE_OBSERVATION');
  const step = { kind: 'tap' as const, point: current.point };
  await executeStep(device, identity, step, guardObservation(identity, view, step, screenAvailable), signal);
}
