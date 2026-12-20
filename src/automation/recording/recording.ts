import { focusEditor } from '../../execution/focus-editor.js';
import { validFocusedText } from '../../execution/field-safety.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { executeStep } from '../../execution/executor.js';
import type { Platform } from '../../devices/types.js';
import { compileStep } from '../scripts/compiler.js';
import { compilePhoneOperation, executePhoneOperation, isPhoneOperation } from '../scripts/phone-operations.js';
import { object } from '../../shared/validation.js';
import { executeTextTarget, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { executeImageTarget, isImageTarget, type ImageTarget } from '../../perception/image/matching.js';
import { pauseVideoCenter } from '../../features/video/player.js';
import { executeVerifiedSearch, type SearchRequest } from '../../features/search/verified-search.js';
import { isTargetUnavailable, isTransientObservation, reason } from '../../execution/observation.js';
import {
  anonymousInput,
  guardObservation,
  isAppIdentifier,
  matchingControls,
  observationId,
  screenAvailable,
  type CommandStep,
  type Selector,
  type StepDevice,
  type View,
} from '../../execution/step-model.js';
import type { Reading, RecordedStep } from './step.js';

type StepGuards = { inApp?: unknown; reading?: unknown; screen?: unknown };
type GuardedStep = {
  action: string;
  inApp?: string;
  reading?: Reading;
  screen?: RecordedStep['screen'];
  step?: CommandStep;
  selector?: Selector;
  observation?: string;
  screenText?: string;
  image?: ImageTarget;
  focus?: { window: string; id: string };
  focused?: { text: string; window: string; fieldId: string; inputType: number; cursor: number };
  videoItem?: string;
  search?: SearchRequest;
  operation?: ReturnType<typeof compilePhoneOperation>;
};

export function isGuardedAction(action: unknown) {
  return isPhoneOperation(action) || ['focusEditor', 'inputFocused', 'check', 'pause', 'tapScreenText', 'checkScreenText', 'tapImage', 'checkImage', 'pauseVideoCenter', 'verifiedSearch'].some(
    (name) => name === action,
  );
}

function compileGuards(guards: StepGuards) {
  const { inApp, reading, screen } = guards;
  if (inApp !== undefined && !isAppIdentifier(inApp)) throw Error('INVALID_STEP_GUARD');
  if (
    reading !== undefined &&
    (!object(reading) ||
      Object.keys(reading).some((key) => !['checked', 'value', 'label'].includes(key)) ||
      (reading.label !== undefined && typeof reading.label !== 'string') ||
      (reading.value !== undefined && typeof reading.value !== 'string') ||
      (reading.checked !== undefined && typeof reading.checked !== 'boolean'))
  )
    throw Error('INVALID_STEP_GUARD');
  if (
    screen !== undefined &&
    (!object(screen) ||
      Object.keys(screen).some((key) => !['width', 'height', 'rotation', 'anchors', 'editor'].includes(key)) ||
      (screen.editor !== undefined && (!object(screen.editor) || Object.keys(screen.editor).length !== 6 ||
        typeof screen.editor.id !== 'string' || typeof screen.editor.role !== 'string' ||
        !Number.isFinite(screen.editor.x) || !Number.isFinite(screen.editor.y) ||
        !Number.isFinite(screen.editor.width) || !Number.isFinite(screen.editor.height))) ||
      typeof screen.width !== 'number' ||
      !Number.isSafeInteger(screen.width) ||
      screen.width <= 0 ||
      typeof screen.height !== 'number' ||
      !Number.isSafeInteger(screen.height) ||
      screen.height <= 0 ||
      !Number.isFinite(screen.rotation) ||
      !Array.isArray(screen.anchors) ||
      screen.anchors.length > 3 ||
      !screen.anchors.every(
        (anchor) =>
          object(anchor) &&
          (!!anchor.id || !!anchor.label) &&
          Object.entries(anchor).every(
            ([key, value]) => ['id', 'label', 'role'].includes(key) && typeof value === 'string',
          ),
      ))
  )
    throw Error('INVALID_STEP_GUARD');
  return {
    inApp,
    reading: reading as Reading | undefined,
    screen: screen as RecordedStep['screen'],
  };
}

export async function compileGuardedStep(
  command: Record<string, unknown>,
  platform: Platform,
  guards: StepGuards = {},
): Promise<GuardedStep> {
  const { action, ...fields } = command;
  if (typeof action !== 'string') throw Error('INVALID_STEP');
  const source = { action, ...compileGuards(guards) };
  if (isPhoneOperation(action)) {
    if (source.reading || (source.screen && action !== 'handoffText')) throw Error('INVALID_STEP_GUARD');
    return { ...source, operation: compilePhoneOperation(action, fields, platform) };
  }
  const only = (...keys: string[]) => Object.keys(fields).every((key) => keys.includes(key));
  // A recorded anonymous field carries the app, screen landmarks, native
  // role and previous value. Recheck the unique keyboard owner on replay.
  const focusedRole = source.inApp && source.screen && source.reading?.value !== undefined &&
    typeof fields.role === 'string' && !('id' in fields || 'label' in fields) ? fields.role : undefined;
  if (action === 'focusEditor') {
    const { window, id } = fields;
    if (platform !== 'android' || !source.inApp || source.reading || source.screen || !only('window', 'id') ||
        typeof window !== 'string' || !window || typeof id !== 'string' || !/^[\da-f]{1,8}$/i.test(id))
      throw Error('INVALID_STEP');
    return { ...source, focus: { window, id } };
  }
  if (action === 'inputFocused') {
    const { text, window, fieldId, inputType, cursor } = fields;
    if (platform !== 'android' || !source.inApp || source.reading || source.screen ||
        !only('text', 'window', 'fieldId', 'inputType', 'cursor') || !validFocusedText(text) ||
        typeof window !== 'string' || !window || typeof fieldId !== 'string' || !/^(?:-?\d+|0x[\da-f]+)$/i.test(fieldId) ||
        typeof inputType !== 'number' || !Number.isSafeInteger(inputType) || inputType <= 0 ||
        typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)
      throw Error('INVALID_STEP');
    return { ...source, focused: { text, window, fieldId, inputType, cursor } };
  }
  if (action === 'verifiedSearch') {
    if (!only('query', 'firstResult') || typeof fields.query !== 'string' || !fields.query.trim() ||
      fields.query.length > 200 || typeof fields.firstResult !== 'boolean' || source.reading || source.screen)
      throw Error('INVALID_STEP');
    return { ...source, search: { query: fields.query, firstResult: fields.firstResult } };
  }
  if (action === 'pauseVideoCenter') {
    if (platform !== 'android' || !only('item') || typeof fields.item !== 'string' ||
      !/^[a-f0-9]{64}$/.test(fields.item) || source.reading || source.screen) throw Error('INVALID_STEP');
    return { ...source, videoItem: fields.item };
  }
  if (action === 'tapScreenText' || action === 'checkScreenText') {
    if (
      !only('text') ||
      typeof fields.text !== 'string' ||
      !fields.text.trim() ||
      fields.text.length > 160 ||
      source.reading ||
      source.screen
    )
      throw Error('INVALID_STEP');
    return { ...source, screenText: fields.text };
  }
  if (action === 'tapImage' || action === 'checkImage') {
    if (
      !only('label', 'anchor') ||
      typeof fields.label !== 'string' ||
      !fields.label.trim() ||
      fields.label.length > 100 ||
      !isImageTarget(fields.anchor) ||
      source.reading ||
      source.screen
    )
      throw Error('INVALID_STEP');
    return { ...source, image: fields.anchor };
  }
  if (action === 'pause') {
    if (!only() || source.reading) throw Error('INVALID_STEP');
    return source;
  }
  if (action === 'check') {
    if (!only('id', 'label', 'role', 'within', 'cardX', 'cardY')) throw Error('INVALID_STEP');
    if (!Object.keys(fields).length && !source.reading) return source;
    if (focusedRole && only('role')) return { ...source, selector: { role: focusedRole } };
    const { step } = await compileStep({ ...fields, action: 'waitFor' }, platform);
    if (step.kind !== 'waitFor') throw Error('INVALID_STEP');
    return { ...source, selector: step.selector };
  }

  const { step, observation } = await compileStep(command, platform);
  const target = 'selector' in step ? step.selector : undefined;
  const selector = target?.id || target?.label || (step.kind === 'input' && focusedRole) ? target : undefined;
  if (source.reading && (!selector || (step.kind === 'waitFor' && step.state === 'hidden')))
    throw Error('INVALID_STEP_GUARD');
  return { ...source, step, selector, observation };
}

export async function executeGuardedStep(
  device: StepDevice,
  identity: string,
  source: GuardedStep,
  signal: AbortSignal,
  recognizeText?: ScreenTextRecognizer,
) {
  const { action, step, screenText, image, videoItem, search, selector, inApp, reading, screen } = source;
  const matches = (view: View) => {
    // Launch, switch and Home are independent of the starting app.
    if (step?.kind !== 'launch' && step?.kind !== 'switchApp' && step?.kind !== 'goHome' &&
        inApp !== undefined && inApp !== view.app) return false;
    if (
      screen &&
      (view.width !== screen.width ||
        view.height !== screen.height ||
        view.rotation !== screen.rotation ||
        screen.anchors.some((anchor) => matchingControls(view, anchor).length !== 1))
    )
      return false;
    if (screen?.editor) {
      const e = screen.editor;
      const [owner, other] = view.controls.filter(c => c.editable && c.focused && !c.secret);
      if (!owner?.enabled || other || owner.id !== e.id || owner.role !== e.role ||
          owner.bounds.x !== e.x || owner.bounds.y !== e.y ||
          owner.bounds.width !== e.width || owner.bounds.height !== e.height) return false;
    }
    if (!selector) return true;
    const hits = matchingControls(view, selector).filter(node =>
      selector.id || selector.label || anonymousInput(view, node));
    if (step?.kind === 'waitFor' && step.state === 'hidden') return hits.length === 0;
    if (hits.length !== 1) return false;
    const [node] = hits;
    return (
      (!step || step.kind === 'waitFor' || node.enabled) &&
      (reading?.label === undefined || node.labels.includes(reading.label)) &&
      (reading?.checked === undefined || node.checked === reading.checked) &&
      (reading?.value === undefined || node.value === reading.value)
    );
  };

  if (source.operation) return executePhoneOperation(source.operation, device, signal, matches);
  const deadline = Date.now() + (step?.kind === 'waitFor' ? step.timeoutMs : 8000);
  let observation = source.observation;
  for (;;) {
    signal.throwIfAborted();
    let view: View | undefined;
    try {
      view = await device.snapshot();
    } catch (error) {
      if (!isTransientObservation(reason(error)) || Date.now() >= deadline) throw error;
    }
    signal.throwIfAborted();
    if (view) {
      screenAvailable(view);
      if (observation && observationId(identity, view) !== observation) throw Error('STALE_OBSERVATION');
      if (step?.kind === 'waitFor') observation = undefined;
      if (matches(view)) {
        try {
          if (source.focus) {
            await focusEditor(device, identity, view, source.focus, signal);
          } else if (source.focused) {
            if (!device.focusedInput) throw Error('KEYBOARD_UNAVAILABLE');
            const expected = source.focused;
            const editor = await device.focusedInput.read(view, signal);
            if (!editor || editor.window !== expected.window || editor.fieldId !== expected.fieldId ||
                editor.cursor !== expected.cursor || editor.inputType !== expected.inputType)
              throw Error('STALE_OBSERVATION');
            await device.focusedInput.insert(view, editor, expected.text, signal);
          } else if (search) {
            const verified = await executeVerifiedSearch(device, identity, view, search, signal);
            if ('reason' in verified) throw Error(verified.reason);
          } else if (videoItem) {
            await pauseVideoCenter(device, identity, view, videoItem, signal);
          } else if (image) {
            await executeImageTarget(device, identity, view, image, action === 'tapImage', signal);
          } else if (screenText) {
            await executeTextTarget(
              device,
              identity,
              view,
              screenText,
              action === 'tapScreenText' ? 'tap' : 'check',
              signal,
              recognizeText,
            );
          } else if (step && step.kind !== 'waitFor') {
            const validate = guardObservation(identity, view, step, (fresh) => {
              if (!matches(fresh) || (observation && observationId(identity, fresh) !== observation))
                throw Error('STALE_OBSERVATION');
            });
            await executeStep(device, identity, step, validate, signal);
          } else if (action === 'pause') {
            await sleep(650, undefined, { signal });
          }
          return;
        } catch (error) {
          const code = reason(error);
          if (!isTargetUnavailable(code) && !isTransientObservation(code)) throw error;
        }
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('RECORDING_STATE_MISMATCH');
    await sleep(Math.min(250, remaining), undefined, { signal });
  }
}
