import { setTimeout as sleep } from 'node:timers/promises';
import type { Platform, StepDevice, View } from '../../devices/types.js';
import { executeAppAction, type AppAction } from '../../execution/app-actions.js';
import { executeListAction, type ListAction } from '../../execution/list-actions.js';
import { executeFormAction, type FormAction } from '../../execution/form-actions.js';
import { observationId, screenAvailable } from '../../execution/guards.js';
import { matchingControls, uniqueSelector, visibleCenter } from '../../execution/selectors.js';
import { readObservation } from '../../execution/observation.js';
import { popupButton } from '../../skills/dialog.js';
import { checkTaskLock, recoverDevice } from '../../skills/readiness.js';
import { operationBindings, validOperationText } from '../workflows/parameters.js';

type PhoneOperation = ListAction | FormAction | AppAction
  | { kind: 'dismissPopup' | 'skipAd' }
  | { kind: 'expandSection' | 'collapseSection' | 'waitForText'; label: string }
  | { kind: 'selectMultiple'; labels: string }
  | { kind: 'pickOption'; label: string; option: string };

const fields = new Map([...operationBindings.values()].map(({ action, fields }) => [action, fields]));
fields.set('scrollToEdge', ['edge']);
fields.set('dismissPopup', []);
fields.set('skipAd', []);

export function isPhoneOperation(action: unknown) {
  return typeof action === 'string' && fields.has(action);
}

export function compilePhoneOperation(kind: string, args: Record<string, unknown>, platform: Platform) {
  const keys = fields.get(kind);
  if (!keys || keys.length !== Object.keys(args).length || keys.some(key => {
    const value = args[key];
    if (key === 'checked') return typeof value !== 'boolean';
    if (key === 'percent') return typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100;
    if (!validOperationText(key, value)) return true;
    if (key === 'direction') return !(kind === 'findInList' ? ['up', 'down'] : ['left', 'right']).includes(value);
    if (key === 'edge') return !['top', 'bottom'].includes(value);
    return false;
  })) throw Error('INVALID_STEP_ARGUMENT');
  return { step: { kind, ...args } as PhoneOperation, platform };
}

function origin(before: View, current: View) {
  if (before.app !== current.app || before.rotation !== current.rotation ||
      before.width !== current.width || before.height !== current.height) throw Error('STALE_OBSERVATION');
  return current;
}

async function waitForLabel(device: StepDevice, initial: View, label: string, signal: AbortSignal, timeout: number) {
  const end = performance.now() + timeout;
  do {
    const current = origin(initial, await recoverDevice(device, signal));
    const hits = matchingControls(current, { label });
    if (hits.length > 1) throw Error('AMBIGUOUS_ELEMENT');
    if (hits.length) {
      visibleCenter(current, hits[0].bounds);
      return current;
    }
    await sleep(200, undefined, { signal });
  } while (performance.now() < end);
  throw Error('WAIT_TIMEOUT');
}

async function dismiss(device: StepDevice, view: View, kind: 'dismissPopup' | 'skipAd', signal: AbortSignal) {
  const skip = kind === 'skipAd';
  const node = popupButton(view, skip);
  if (!node) throw Error('POPUP_TARGET_UNAVAILABLE');
  const selector = uniqueSelector(view, node, false);
  if (!selector) throw Error('AMBIGUOUS_ELEMENT');
  const tap = { kind: 'tap' as const, selector };
  signal.throwIfAborted();
  await device.perform(tap, view, node, signal);
  for (const delay of [100, 180, 300, 500, 750]) {
    await sleep(delay, undefined, { signal });
    await checkTaskLock(device, signal);
    const after = origin(view, await readObservation(() => device.snapshot(), signal));
    if (matchingControls(after, selector).length || popupButton(after, skip)) continue;
    screenAvailable(after);
    return;
  }
  throw Error('POPUP_DISMISS_UNVERIFIED');
}

function disclosure(view: View, label: string, expand: boolean) {
  const key = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const words = expand ? ['展开', 'expand', 'show more'] : ['收起', '折叠', 'collapse', 'show less'];
  const matches = view.controls.filter(c => c.enabled && !c.editable && c.checked === undefined &&
    (c.clickable || /Button/i.test(c.role)) && c.labels.some(s => words.some(word =>
      key(s) === key(word + label) || key(s) === key(label + word) ||
      (key(s) === key(word) && c.labels.includes(label)))));
  if (matches.length > 1) throw Error('AMBIGUOUS_ELEMENT');
  return matches[0];
}

async function section(device: StepDevice, view: View, label: string, expand: boolean, signal: AbortSignal) {
  const node = disclosure(view, label, expand);
  const other = disclosure(view, label, !expand);
  if (node && other) throw Error('AMBIGUOUS_ELEMENT');
  if (other) { visibleCenter(view, other.bounds); return; }
  if (!node) throw Error('ELEMENT_NOT_FOUND');
  visibleCenter(view, node.bounds);
  const selector = uniqueSelector(view, node, false);
  if (!selector) throw Error('AMBIGUOUS_ELEMENT');
  const tap = { kind: 'tap' as const, selector };
  signal.throwIfAborted();
  await device.perform(tap, view, node, signal);
  for (const delay of [100, 250, 450]) {
    await sleep(delay, undefined, { signal });
    const after = origin(view, await recoverDevice(device, signal));
    const next = disclosure(after, label, !expand);
    if (next && !disclosure(after, label, expand)) { visibleCenter(after, next.bounds); return; }
  }
  throw Error('SECTION_STATE_UNVERIFIED');
}

function checkboxes(view: View, labels: string[]) {
  return labels.map(label => {
    const [box, more] = matchingControls(view, { label });
    if (!box || more || !box.enabled || box.editable || box.navigation ||
        !/checkbox$/i.test(box.role) || typeof box.checked !== 'boolean')
      throw Error('CHECKBOX_UNAVAILABLE');
    visibleCenter(view, box.bounds);
    return box;
  });
}

// Resolve the page once. Only the operation itself may retry reads. An
// outer replay loop must never repeat a partially completed operation.
export async function executePhoneOperation(operation: ReturnType<typeof compilePhoneOperation>,
  device: StepDevice, signal: AbortSignal, matches: (view: View) => boolean) {
  const { step, platform } = operation;
  const read = async () => {
    const restored = await checkTaskLock(device, signal);
    const view = restored ?? await readObservation(() => device.snapshot(), signal);
    screenAvailable(view);
    if (!matches(view)) throw Error('RECORDING_STATE_MISMATCH');
    return view;
  };
  const view = await read();
  switch (step.kind) {
    case 'switchByName': case 'handoffText':
      return executeAppAction(step, view, device, platform, signal);
    case 'findInList': case 'openListItem': case 'swipeRow': case 'scrollToEdge':
      return executeListAction(step, view, device, signal);
    case 'openPicker': case 'chooseOption': case 'setSlider': case 'setChecked': case 'fillField':
      return executeFormAction(step, view, device, signal);
    case 'pickOption': {
      await executeFormAction({ kind: 'openPicker', label: step.label }, view, device, signal);
      const menu = await waitForLabel(device, view, step.option, signal, 2500);
      return executeFormAction({ kind: 'chooseOption', label: step.option }, menu, device, signal);
    }
    case 'selectMultiple': {
      const labels = step.labels.split('|').map(s => s.trim());
      const initial = checkboxes(view, labels);
      if (new Set(initial).size !== labels.length) throw Error('AMBIGUOUS_ELEMENT');
      for (const label of labels) {
        const current = origin(view, await read());
        if (current.window !== view.window || current.windowIdentity !== view.windowIdentity)
          throw Error('STALE_OBSERVATION');
        const now = checkboxes(current, labels);
        if (new Set(now).size !== labels.length ||
            now.some((box, i) => box.id !== initial[i].id || box.role !== initial[i].role))
          throw Error('STALE_OBSERVATION');
        await executeFormAction({ kind: 'setChecked', label, checked: true }, current, device, signal);
      }
      if (!checkboxes(origin(view, await read()), labels).every(c => c.checked)) throw Error('SWITCH_STATE_UNVERIFIED');
      return;
    }
    case 'waitForText':
      await waitForLabel(device, view, step.label, signal, 5000);
      return;
    case 'dismissPopup': case 'skipAd': case 'expandSection': case 'collapseSection': {
      const fresh = await read();
      if (observationId('', view) !== observationId('', fresh)) throw Error('STALE_OBSERVATION');
      return 'label' in step
        ? section(device, fresh, step.label, step.kind === 'expandSection', signal)
        : dismiss(device, fresh, step.kind, signal);
    }
  }
}
