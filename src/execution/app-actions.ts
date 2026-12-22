import { setTimeout as sleep } from 'node:timers/promises';
import type { Platform, StepDevice, View } from '../devices/types.js';
import { bluetoothDefinition } from '../features/bluetooth/task.js';
import { appLookup, launchIdPattern } from '../skills/application.js';
import { checkDeviceLock, guardObservation, screenAvailable } from './guards.js';
import { isTargetUnavailable, isTransientObservation, observationFailure, readObservation, reason } from './observation.js';
import { containsPoint, hasWrittenValue, resolveControl, visibleCenter } from './selectors.js';
import { checkOrdinaryField, sensitiveText } from './field-safety.js';

export type AppAction =
  | { kind: 'switchByName'; appName: string }
  | { kind: 'handoffText'; appName: string; label: string };

function sourceField(view: View) {
  const field = resolveControl(view, {}, true);
  checkOrdinaryField(view, field);
  const text = field.value;
  // Reject newlines and WebDriver special keys, including Return and Enter.
  if (!text?.trim() || text.length > 200 || /[\p{Cc}\p{Cs}\u2028\u2029\uE000-\uE05D]/u.test(text))
    throw Error('INVALID_INPUT_TEXT');
  if (/^[•●*]{3,}$/.test(text) || sensitiveText.test(text))
    throw observationFailure('SENSITIVE_OR_BLOCKED_SCREEN', 'HANDOFF_SENSITIVE_VALUE');
  return { field, text };
}

async function resolveApp(device: StepDevice, platform: Platform, signal: AbortSignal, name: string) {
  const apps = appLookup(device, platform, signal);
  if (launchIdPattern.test(name)) return apps.byId(name);
  const [id, other] = await apps.byName(name);
  if (!id) throw Error('APP_NAME_UNRESOLVED');
  if (other) throw Error('AMBIGUOUS_APP_NAME');
  return id;
}

async function snapshot(device: StepDevice, signal: AbortSignal) {
  const view = await readObservation(async () => {
    await checkDeviceLock(device);
    signal.throwIfAborted();
    return device.snapshot();
  }, signal);
  screenAvailable(view);
  return view;
}

// A form can expose its caption twice, as static text and as the field's
// hint. Only editors are candidates, even if their native roles differ.
function emptyField(view: View, label: string) {
  const [candidate, other] = view.controls.filter(c => c.editable && c.labels.includes(label));
  if (!candidate) return;
  if (other) throw Error('HANDOFF_FIELD_UNAVAILABLE');
  // A newly opened app may expose a background editor underneath its alert.
  const center = visibleCenter(view, candidate.bounds);
  if (view.controls.slice(view.controls.indexOf(candidate) + 1).some(c =>
    /Alert|Dialog|Sheet/.test(c.role) && containsPoint(c.bounds, center)))
    throw Error('HANDOFF_FIELD_UNAVAILABLE');
  const field = resolveControl(view, { label, role: candidate.role }, true);
  checkOrdinaryField(view, field);
  if (field.value !== '') throw Error('HANDOFF_TARGET_NOT_EMPTY');
  return field;
}

// Two foreground reads must agree. A delayed editor may appear after the
// app opens. Only observations are retried, never the launch or the input.
async function destination(device: StepDevice, app: string, signal: AbortSignal, label?: string) {
  let matched = false;
  for (const delay of [0, 150, 250, 400, 800, 1200, 1600, 2000, 2500]) {
    if (delay) await sleep(delay, undefined, { signal });
    await checkDeviceLock(device);
    signal.throwIfAborted();
    const current = await readObservation(() => device.foregroundApp(), signal);
    if (current !== app) {
      if (matched) throw Error('APP_NOT_FOREGROUND');
      continue;
    }
    if (!matched) { matched = true; continue; }
    if (label === undefined) return;
    const view = await snapshot(device, signal);
    if (view.app !== app) throw Error('APP_NOT_FOREGROUND');
    const field = emptyField(view, label);
    if (field) return { view, field };
  }
  throw Error(matched && label !== undefined ? 'HANDOFF_FIELD_UNAVAILABLE' : 'APP_NOT_FOREGROUND');
}

export async function executeAppAction(step: AppAction, view: View, device: StepDevice, platform: Platform,
  signal: AbortSignal = new AbortController().signal): Promise<void> {
  signal.throwIfAborted();
  screenAvailable(view);
  if (step.kind === 'handoffText' && !step.label?.trim()) throw Error('INVALID_SELECTOR');
  const source = step.kind === 'handoffText' ? sourceField(view) : undefined;
  const requested = await resolveApp(device, platform, signal, step.appName);
  const expected = requested === 'settings' ? bluetoothDefinition.apps[platform] : requested;
  const assertTarget = (actual: string) => {
    if (source && actual === view.app) throw Error('HANDOFF_SAME_APP');
    // Android invokes the Settings intent and can resolve an OEM package.
    if (actual !== expected && !(platform === 'android' && requested === 'settings' && !source))
      throw Error('APP_NOT_FOREGROUND');
  };
  assertTarget(expected);
  if (source) {
    const fresh = await snapshot(device, signal);
    const owner = sourceField(fresh);
    if (fresh.focusedEditorIdentity !== view.focusedEditorIdentity || fresh.windowIdentity !== view.windowIdentity ||
        owner.field.id !== source.field.id || owner.field.role !== source.field.role || owner.text !== source.text ||
        !hasWrittenValue(view, fresh, source.field, undefined, source.text))
      throw observationFailure('STALE_OBSERVATION', 'HANDOFF_SOURCE_FIELD_CHANGED');
  }
  await checkDeviceLock(device);
  const current = await readObservation(() => device.foregroundApp(), signal);
  if (source && current !== view.app) throw observationFailure('STALE_OBSERVATION', 'HANDOFF_SOURCE_APP_CHANGED');

  try {
    const target = current === expected ? current :
      await device.launch({ kind: 'switchApp', app: requested }, assertTarget, signal);
    assertTarget(target);
    const label = step.kind === 'handoffText' ? step.label : undefined;
    const to = await destination(device, target, signal, label);
    if (!source || !to || !label) return;
    const write = { kind: 'input' as const, selector: { label, role: to.field.role }, text: source.text, replace: false };
    const before = await snapshot(device, signal);
    guardObservation('', to.view, write)(before);
    const field = emptyField(before, label);
    if (!field || before.windowIdentity !== to.view.windowIdentity) throw Error('HANDOFF_FIELD_UNAVAILABLE');
    signal.throwIfAborted();
    await device.perform(write, before, field, signal);
    for (const delay of [0, 150, 300]) {
      if (delay) await sleep(delay, undefined, { signal });
      const after = await snapshot(device, signal);
      if (after.app !== target) throw Error('APP_NOT_FOREGROUND');
      if (hasWrittenValue(before, after, field, label, source.text)) return;
    }
    throw Error('INPUT_NOT_VERIFIED');
  } catch (error) {
    const code = reason(error);
    if (code !== 'ACTION_OUTCOME_UNKNOWN') signal.throwIfAborted();
    // Never propagate a driver message containing the source value or retry
    // a partially completed cross-app action.
    if (isTargetUnavailable(code) || isTransientObservation(code))
      throw Error(source ? 'HANDOFF_FIELD_UNAVAILABLE' : 'APP_NOT_FOREGROUND');
    throw Error(code);
  }
}
