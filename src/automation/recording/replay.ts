import type { CommandStep, Control, Platform, Selector, StepDevice, View } from '../../devices/types.js';
import { checkOrdinaryField, sensitiveText, validFocusedText } from '../../execution/field-safety.js';
import { confirmationTarget, isWriteTarget } from '../../execution/intent.js';
import { reason, withObservationSignal } from '../../execution/observation.js';
import {
  checkDeviceLock, compileStep, containsPoint, executeStep, guardObservation, hasWrittenValue, inputValue,
  isAppIdentifier, matchingControls, pointInView, resolveControl, screenAvailable, visibleCenter,
} from '../../execution/steps.js';
import { object } from '../../shared/validation.js';
import { maxDemonstrationSteps, type Reading } from './step.js';

type Screen = { width: number; height: number; rotation: number; anchors: Selector[] };
type ReplayStep = {
  action: string;
  inApp?: string;
  screen?: Screen;
  reading?: Reading;
  command: CommandStep | { kind: 'check'; selector?: Selector };
};

function invalid(): never { throw Error('INVALID_RECORDING'); }
function unsafe(): never { throw Error('UNSAFE_REPLAY_STEP'); }
function changed(): never { throw Error('REPLAY_CONTEXT_CHANGED'); }

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).every(key => keys.includes(key));
}

function protectedText(value: string) {
  const text = value.normalize('NFKC').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  return sensitiveText.test(text) || /^(?:[•●*]{3,}|(?:\d[ -]?){4,})$|(?:\d[ -]?){10,}|\b(?:api key|bearer)\b/i.test(text.trim());
}

function checkedText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\p{Cc}\p{Cs}]/u.test(value)) invalid();
  if (protectedText(value)) unsafe();
  return value;
}

function parseReading(raw: unknown): Reading | undefined {
  if (raw === undefined) return;
  if (!fields(raw, ['checked', 'value', 'label']) || !Object.keys(raw).length) invalid();
  const result: Reading = {};
  if (raw.checked !== undefined) {
    if (typeof raw.checked !== 'boolean') invalid();
    result.checked = raw.checked;
  }
  if (raw.label !== undefined) result.label = checkedText(raw.label);
  if (raw.value !== undefined) result.value = raw.value === '' ? '' : checkedText(raw.value);
  return result;
}

function parseScreen(raw: unknown, platform: Platform): Screen | undefined {
  if (raw === undefined) return;
  if (!fields(raw, ['width', 'height', 'rotation', 'anchors'])) invalid();
  const { width, height, rotation, anchors } = raw;
  if (typeof width !== 'number' || typeof height !== 'number' ||
      ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384) ||
      typeof rotation !== 'number' || ![0, 90, 180, 270].includes(rotation) ||
      !Array.isArray(anchors) || anchors.length > 3) invalid();
  const selectors = anchors.map(anchor => {
    if (!fields(anchor, ['id', 'label', 'role'])) invalid();
    for (const value of Object.values(anchor)) checkedText(value);
    const { step } = compileStep({ action: 'tap', ...anchor }, platform);
    if (step.kind !== 'tap' || !('selector' in step)) invalid();
    return step.selector;
  });
  if (new Set(selectors.map(selector => JSON.stringify(selector))).size !== selectors.length) invalid();
  return { width, height, rotation, anchors: selectors };
}

const supported = new Set(['launchApp', 'launch', 'switchApp', 'goHome', 'recentApps', 'back', 'dismissKeyboard',
  'tap', 'swipe', 'input', 'waitFor', 'check']);

function parseStep(raw: unknown, platform: Platform): ReplayStep {
  if (!object(raw) || typeof raw.action !== 'string') invalid();
  const { action, inApp, screen: geometry, reading: observed, ...args } = raw;
  if (!supported.has(action)) throw Error('UNSUPPORTED_REPLAY_STEP');
  // Promoted launcher taps have only the verified destination package.
  if (inApp === undefined && action !== 'launchApp') unsafe();
  if (inApp !== undefined && !isAppIdentifier(inApp)) invalid();
  const screen = parseScreen(geometry, platform), reading = parseReading(observed);
  if (action === 'check' && !Object.keys(args).length && !reading)
    return { action, inApp, screen, command: { kind: 'check' } };
  if ('observation' in args || 'x' in args || 'y' in args || 'cardX' in args || 'cardY' in args ||
      'ability' in args || 'module' in args) unsafe();
  if (action === 'check' && ('state' in args || 'timeoutMs' in args)) invalid();
  for (const key of ['id', 'label', 'role', 'within']) if (args[key] !== undefined) checkedText(args[key]);
  const { step } = compileStep({ action: action === 'check' ? 'waitFor' : action, ...args }, platform);
  if (reading && (!('selector' in step) || !step.selector || (step.kind === 'waitFor' && step.state === 'hidden'))) invalid();
  if (step.kind === 'tap' || (step.kind === 'back' && step.selector)) {
    if (!('selector' in step) || !step.selector || reading?.checked !== undefined) unsafe();
    if (riskyId(step.selector.id) || [step.selector.label, reading?.label].some(label => label && riskyLabel(label))) unsafe();
  }
  if (step.kind === 'input') {
    if (!(step.selector.id || step.selector.label) || reading?.value === undefined ||
        !validFocusedText(step.text) || protectedText(step.text) || protectedText(inputValue(reading.value, step))) unsafe();
  }
  if (step.kind === 'back' && !step.selector && !screen?.anchors.length) unsafe();
  if (step.kind === 'swipe') {
    // Restrict geometry-dependent movement to short vertical page scrolling.
    const { from, to, duration } = step;
    if (!screen || screen.anchors.length < 2 || duration < 100 || duration > 1000 ||
        Math.abs(from.x - to.x) > 0.08 || Math.abs(from.y - to.y) < 0.15 ||
        [from.x, from.y, to.x, to.y].some(n => n < 0.1 || n > 0.9)) unsafe();
  }
  const command = action === 'check' && step.kind === 'waitFor'
    ? { kind: 'check' as const, selector: step.selector } : step;
  return { action, inApp, screen, reading, command };
}

// Validate and copy every step before opening a device session. Versionless
// documents come from the existing conversation recording endpoint.
export async function prepareReplay(recording: unknown, platform: Platform) {
  if (!fields(recording, ['platform', 'schemaVersion', 'steps']) ||
      (recording.schemaVersion !== undefined && recording.schemaVersion !== 1) ||
      typeof recording.platform !== 'string' || !['android', 'ios', 'harmony'].includes(recording.platform) ||
      !Array.isArray(recording.steps) || !recording.steps.length || recording.steps.length > maxDemonstrationSteps) invalid();
  if (recording.platform !== platform) throw Error('RECORDING_PLATFORM_MISMATCH');
  try {
    const steps = Array.from(recording.steps, raw => parseStep(raw, platform));
    return { platform, steps };
  } catch (error) {
    if (['UNSUPPORTED_REPLAY_STEP', 'UNSAFE_REPLAY_STEP'].includes(reason(error))) throw error;
    invalid();
  }
}

function riskyLabel(label: string) {
  return isWriteTarget(label) || confirmationTarget(label) ||
    /^(?:确定|确认|同意|允许|登录|退出登录|分享|ok\b|yes\b|share\b|sign (?:in|out)\b|log (?:in|out)\b)/i.test(label.trim());
}

function riskyId(id?: string) {
  const name = id?.split('/').at(-1)?.replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_.:-]+/g, ' ').replace(/^(?:(?:btn|button|action|menu|icon|iv|tv|fab|chat|msg|message) )+/i, '');
  return !!name && (riskyLabel(name) || protectedText(name));
}

function riskyTarget(node: Control) {
  return node.secret || riskyId(node.id) || isWriteTarget(node) ||
    node.labels.some(label => riskyLabel(label) || protectedText(label)) ||
    /Slider|SeekBar|Picker|ProgressBar/i.test(node.role);
}

function verify(view: View, item: ReplayStep) {
  screenAvailable(view);
  const { screen, inApp, reading, command } = item;
  if (view.visualFallback || (inApp && view.app !== inApp)) changed();
  if (screen) {
    if (view.width !== screen.width || view.height !== screen.height || view.rotation !== screen.rotation) changed();
    const anchors = new Set<Control>();
    for (const selector of screen.anchors) {
      const [node, other] = matchingControls(view, selector);
      if (!node || other || node.editable || !node.labels.length || anchors.has(node)) changed();
      visibleCenter(view, node.bounds);
      anchors.add(node);
    }
  }
  if (command.kind === 'swipe') {
    for (const point of [command.from, command.to]) {
      const pixel = pointInView(view, point);
      if (view.controls.some(node => containsPoint(node.bounds, pixel) && (node.editable || riskyTarget(node)))) unsafe();
    }
  }
  if (!('selector' in command) || !command.selector) return;
  const [node, other] = matchingControls(view, command.selector);
  if (command.kind === 'waitFor' && (command.state === 'hidden' || !node || other)) return;
  const check = command.kind === 'check' || command.kind === 'waitFor';
  if (!node || other) throw Error(check ? 'REPLAY_CHECK_FAILED' : 'REPLAY_CONTEXT_CHANGED');
  const center = visibleCenter(view, node.bounds);
  if (node.editable || command.kind === 'input') {
    checkOrdinaryField(view, node);
    if (node.value && protectedText(node.value)) unsafe();
  }
  if ((reading?.label !== undefined && !node.labels.includes(reading.label)) ||
      (reading?.value !== undefined && (!node.editable || node.value !== reading.value)) ||
      (reading?.checked !== undefined && node.checked !== reading.checked))
    throw Error(check ? 'REPLAY_CHECK_FAILED' : 'REPLAY_CONTEXT_CHANGED');
  if (check) return;
  resolveControl(view, command.selector, command.kind === 'input');
  if (view.controls.some(c => containsPoint(c.bounds, center) && riskyTarget(c))) unsafe();
  return node;
}

export async function replayRecording(
  plan: Awaited<ReturnType<typeof prepareReplay>>, device: StepDevice, identity: string, signal: AbortSignal,
  onStep: (index: number, action: string) => void,
) {
  async function observe() {
    signal.throwIfAborted();
    await checkDeviceLock(device);
    signal.throwIfAborted();
    const view = await withObservationSignal(signal, () => device.snapshot());
    signal.throwIfAborted();
    screenAvailable(view);
    return view;
  }
  for (const [index, item] of plan.steps.entries()) {
    const command = item.command;
    const before = await observe();
    const node = verify(before, item);
    if (command.kind === 'waitFor') {
      // The target may appear or disappear while waiting, but its surrounding
      // application and all recorded landmarks must still match.
      await executeStep(device, identity, command, undefined, signal, view => { verify(view, item); });
    } else {
      const guard = guardObservation(identity, before, command, view => {
        if (before.windowIdentity !== view.windowIdentity) changed();
        verify(view, item);
      });
      if (command.kind === 'check') guard(await observe());
      else await executeStep(device, identity, command, guard, signal);
      if (command.kind === 'input') {
        const after = await observe();
        const expected = inputValue(item.reading!.value!, command);
        if (!node || !hasWrittenValue(before, after, node, command.selector.label, expected))
          throw Error('INPUT_NOT_VERIFIED');
      }
    }
    signal.throwIfAborted();
    onStep(index + 1, item.action);
  }
}
