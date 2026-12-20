import { setTimeout as sleep } from 'node:timers/promises';
import type { Control, Step, StepDevice, View } from '../devices/types.js';
import { recoverDevice } from '../skills/readiness.js';
import { observationId, screenAvailable } from './guards.js';
import { checkOrdinaryField } from './field-safety.js';
import { containsPoint, hasWrittenValue, matchingControls, pointInView, uniqueSelector, visibleCenter } from './selectors.js';

export type FormAction =
  | { kind: 'setChecked'; label: string; checked: boolean }
  | { kind: 'chooseOption'; label: string }
  | { kind: 'openPicker'; label: string }
  | { kind: 'setSlider'; label: string; percent: number }
  | { kind: 'fillField'; label: string; text: string };

const toggle = /(?:Switch(?:Compat)?|Toggle(?:Button)?|CheckBox|Radio(?:Button)?|CheckedTextView)$/i;
const picker = /(?:Spinner|ComboBox|Select|Picker|DropDown(?:List)?|MenuButton)$/i;
const choice = /(?:Option|MenuItem|ListItem|Cell|Radio(?:Button)?|CheckedTextView|PickerWheel|PickerItem)$/i;
const menu = /(?:List(?:View)?|Menu|Picker|Calendar|GridView|Table|CollectionView)$/i;

function target(view: View, step: FormAction) {
  const hits = matchingControls(view, { label: step.label });
  // A static caption may repeat an editable field's exact hint.
  const [node, other] = step.kind === 'fillField' ? hits.filter(c => c.editable) : hits;
  if (!node) throw Error('ELEMENT_NOT_FOUND');
  if (other) throw Error('AMBIGUOUS_ELEMENT');
  if (!node.enabled) throw Error('ELEMENT_DISABLED');
  if (node.navigation || node.secret) throw Error('FORM_CONTROL_UNSUPPORTED');
  visibleCenter(view, node.bounds);
  return node;
}

function percentage(node: Control) {
  const match = /^(\d{1,3}(?:\.\d+)?)\s*[%％]$/.exec(node.value?.trim() ?? '');
  return match && Number(match[1]) <= 100 ? Number(match[1]) : undefined;
}

function sliderPoint(view: View, node: Control, percent: number) {
  const b = node.bounds;
  if (!/(?:Slider|SeekBar)$/i.test(node.role) || b.width <= b.height || b.x < 0 || b.y < 0 ||
      b.x + b.width > view.width || b.y + b.height > view.height || view.width < 2 || view.height < 2)
    throw Error('FORM_CONTROL_UNSUPPORTED');
  return { x: (b.x + (b.width - 1) * percent / 100) / (view.width - 1),
    y: visibleCenter(view, b).y / (view.height - 1) };
}

function prepare(step: FormAction, view: View, node: Control): Step | undefined {
  const selector = uniqueSelector(view, node, false);
  if (!selector) throw Error('AMBIGUOUS_ELEMENT');
  if (step.kind === 'fillField') {
    if (!node.editable || node.value === undefined) throw Error('ORDINARY_EDITABLE_FIELD_REQUIRED');
    checkOrdinaryField(view, node);
    if (!step.text.trim() || step.text.length > 200 || /[\p{Cc}\p{Cs}\u2028\u2029\uE000-\uE05D]/u.test(step.text))
      throw Error('INVALID_INPUT_TEXT');
    if (node.value === step.text) return;
    return { kind: 'input', selector, text: step.text, replace: true };
  }
  if (node.editable) throw Error('FORM_CONTROL_UNSUPPORTED');
  if (step.kind === 'setChecked') {
    if (!toggle.test(node.role) || typeof node.checked !== 'boolean') throw Error('FORM_CONTROL_UNSUPPORTED');
    if (node.checked === step.checked) return;
    if (!step.checked && /Radio(?:Button)?$/i.test(node.role)) throw Error('FORM_CONTROL_UNSUPPORTED');
  } else if (step.kind === 'setSlider') {
    const current = percentage(node);
    if (current === undefined || !Number.isInteger(step.percent) || step.percent < 0 || step.percent > 100)
      throw Error('FORM_CONTROL_UNSUPPORTED');
    const from = sliderPoint(view, node, current), to = sliderPoint(view, node, step.percent);
    if (Math.round(current) === step.percent) return;
    if (pointInView(view, from).x === pointInView(view, to).x) throw Error('FORM_CONTROL_UNSUPPORTED');
    return { kind: 'swipe', from, to, duration: 450 };
  } else if (step.kind === 'openPicker') {
    if (!picker.test(node.role) && !/(?:Button|Cell|ListItem)$/.test(node.role))
      throw Error('FORM_CONTROL_UNSUPPORTED');
  } else {
    const center = visibleCenter(view, node.bounds);
    const inside = view.controls.some(c => c !== node && menu.test(c.role) && containsPoint(c.bounds, center));
    if (!choice.test(node.role) && !(inside && (node.clickable || /(?:Button|Text|TextView)$/.test(node.role))))
      throw Error('FORM_CONTROL_UNSUPPORTED');
    if (node.checked === true) return;
  }
  return { kind: 'tap', selector };
}

function verified(step: FormAction, before: View, node: Control, after: View) {
  if (before.app !== after.app || before.width !== after.width || before.height !== after.height ||
      before.rotation !== after.rotation) return false;
  if (step.kind === 'fillField') return hasWrittenValue(before, after, node, step.label, step.text);
  const hits = matchingControls(after, { label: step.label });
  const current = hits.length === 1 && hits[0].role === node.role && hits[0].id === node.id ? hits[0] : undefined;
  if (step.kind === 'openPicker') {
    const key = (c: Control) => JSON.stringify([c.role, c.labels, c.bounds]);
    const previous = new Set(before.controls.map(key));
    return after.controls.some(c => (menu.test(c.role) || choice.test(c.role)) && !previous.has(key(c)));
  }
  if (step.kind === 'chooseOption') {
    if (current?.checked === true) return true;
    // Menu disappearance alone can also mean cancellation. Look for the
    // selected value on a different control after the menu closes.
    return !current && hits.length === 1 && !choice.test(hits[0].role) &&
      !after.controls.some(c => c.role === node.role && c.id === node.id);
  }
  if (!current || before.window !== after.window || before.windowIdentity !== after.windowIdentity) return false;
  if (step.kind === 'setChecked') return current.checked === step.checked;
  const value = percentage(current);
  return value !== undefined && Math.round(value) === step.percent;
}

export async function executeFormAction(step: FormAction, view: View, device: StepDevice, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  screenAvailable(view);
  const fresh = await recoverDevice(device, signal);
  if (observationId('', view) !== observationId('', fresh) || view.windowIdentity !== fresh.windowIdentity ||
      view.focusedEditorIdentity !== fresh.focusedEditorIdentity) throw Error('STALE_OBSERVATION');
  const node = target(fresh, step);
  const action = prepare(step, fresh, node);
  if (!action) return;
  signal?.throwIfAborted();
  await device.perform(action, fresh, action.kind === 'swipe' ? undefined : node, signal);
  // Only read after dispatch. An uncertain result must never toggle twice.
  for (const delay of [0, 120, 250, 400]) {
    if (delay) await sleep(delay, undefined, { signal });
    const after = await recoverDevice(device, signal);
    if (verified(step, fresh, node, after)) return;
    if (after.app !== fresh.app) break;
  }
  throw Error('FORM_RESULT_UNVERIFIED');
}
