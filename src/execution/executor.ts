import { setTimeout as sleep } from 'node:timers/promises';
import type { CommentCloseProof } from '../features/video/comment-panel.js';
import type { Device } from '../features/bluetooth/navigation.js';
import { deviceSkills } from '../skills/registry.js';
import { editMenuTarget } from './edit-menu.js';
import { isTransientObservation, observationFailure, reason } from './observation.js';
import {
  checkVisualBounds, checkVisualTarget, containsPoint, matchingControls, observationId, pointInView, resolveControl,
  visibleCenter,
  type CommandStep, type Point, type StepDevice, type View, type WaitStep,
} from './step-model.js';

export class AppNotForeground extends Error {
  constructor(readonly targetApp: string) {
    super('APP_NOT_FOREGROUND');
  }
}

export async function verifyForeground(
  read: () => Promise<string>,
  target: string,
  timeoutMs = 10000,
  signal?: AbortSignal,
) {
  const deadline = performance.now() + timeoutMs;
  let matched = false;
  do {
    signal?.throwIfAborted();
    let app: string | undefined;
    try {
      app = await read();
    } catch (error) {
      if (!isTransientObservation(reason(error))) throw error;
    }
    signal?.throwIfAborted();
    if (app === target && matched) return app;
    matched = app === target;
    if (performance.now() >= deadline) break;
    await sleep(Math.min(250, Math.max(0, deadline - performance.now())), undefined, { signal });
  } while (performance.now() <= deadline);
  throw new AppNotForeground(target);
}

type Expected = string | ((view: View) => void);
type Hooks = {
  decisionFrame?: View;
  inspectFrame?: () => Promise<void>;
  launch?: (targetApp: string) => void;
  commentClosed?: (proof: CommentCloseProof) => void;
  beforeSwipe?: (view: View) => void;
  verifyAfterDispatchError?: () => Promise<boolean>;
};
type Guard = ((view: View) => void) | Hooks;

// A conversation gesture is bound to the exact frame used for planning.
// Native drivers may return the same view on a subsequent observation.
const decisions = new WeakMap<View, CommandStep | null>();

export function isDecisionGesture(view: View, step: CommandStep) {
  return decisions.get(view) === step;
}

type DecisionStep = Extract<CommandStep, { kind: 'swipe' | 'tap' | 'back' | 'dismissKeyboard' }>;

async function performDecision(
  device: StepDevice, view: View, step: DecisionStep, signal: AbortSignal,
  beforeDispatch?: (view: View) => void, hooks?: Hooks,
) {
  signal.throwIfAborted();
  if (decisions.has(view)) throw observationFailure('STALE_OBSERVATION', 'DECISION_FRAME_USED');
  const points = step.kind === 'swipe' ? [step.from, step.to] : 'point' in step ? [step.point] : [];
  for (const point of points) {
    if (![point.x, point.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
      throw Error('COORDINATE_OUT_OF_RANGE');
  }
  checkVisualBounds(view, step);
  const node = 'selector' in step && step.selector ? resolveControl(view, step.selector, false) : undefined;
  if (node) visibleCenter(view, node.bounds);
  if (step.kind === 'back' && node && !node.navigation) throw Error('NAVIGATION_BUTTON_REQUIRED');
  decisions.set(view, step);
  try {
    beforeDispatch?.(view);
    signal.throwIfAborted();
    if (step.kind === 'back') {
      if (!step.selector) return await device.back(signal);
      await device.perform({ kind: 'tap', selector: step.selector }, view, node, signal);
      return;
    }
    if (step.kind === 'dismissKeyboard') {
      if (!device.dismissKeyboard) throw Error('KEYBOARD_UNAVAILABLE');
      return await device.dismissKeyboard(signal);
    }
    if (step.kind === 'swipe') hooks?.beforeSwipe?.(view);
    signal.throwIfAborted();
    const verified = await device.perform(step, view, node, signal, hooks?.verifyAfterDispatchError);
    if (verified) hooks?.commentClosed?.(verified);
  } finally {
    if (view.visualFallback) decisions.set(view, null);
    else decisions.delete(view);
  }
}

export function executeDecisionTap(device: StepDevice, view: View, { x, y }: Point, signal: AbortSignal) {
  return performDecision(device, view, { kind: 'tap', point: { x, y } }, signal);
}

// Run local, read-only image analysis while obtaining the independent
// pre-dispatch observation. Never dispatch with a queued or stale read.
export async function inspectWhileReading(inspect: () => Promise<void>, read: () => Promise<View>) {
  const [frame, analysis] = await Promise.allSettled([
    read().then(view => ({ view, at: performance.now() })), inspect(),
  ]);
  if (analysis.status === 'rejected') throw analysis.reason;
  if (frame.status === 'rejected') throw frame.reason;
  return performance.now() - frame.value.at <= 250 ? frame.value.view : read();
}

export class ActionExecutor {
  constructor(
    private readonly device: StepDevice,
    private readonly identity: string,
    private readonly signal?: AbortSignal,
  ) {}

  private validate(view: View, expected?: Expected) {
    const id = observationId(this.identity, view);
    if (typeof expected === 'function') expected(view);
    else if (expected && expected !== id) throw observationFailure('STALE_OBSERVATION', 'ACTION_OBSERVATION_CHANGED');
    return id;
  }

  private async waitFor(step: WaitStep, expected?: Expected, guard?: Guard) {
    const { device, identity, signal } = this;
    const end = Date.now() + step.timeoutMs;
    let first = true;
    let lastIssue = 'WAIT_TIMEOUT';
    for (;;) {
      signal?.throwIfAborted();
      let current: View | undefined;
      try {
        current = await device.snapshot();
      } catch (error) {
        if (!isTransientObservation(reason(error))) throw error;
        lastIssue = reason(error);
      }
      signal?.throwIfAborted();
      // A missing hierarchy is not evidence that a target disappeared.
      if (current?.visualFallback) lastIssue = 'LAYOUT_UNAVAILABLE';
      else if (current) {
        if (typeof guard === 'function') guard(current);
        const token = first ? this.validate(current, expected) : observationId(identity, current);
        first = false;
        const hits = matchingControls(current, step.selector);
        lastIssue = hits.length > 1 ? 'AMBIGUOUS_ELEMENT' : 'WAIT_TIMEOUT';
        if (hits.length === (step.state === 'visible' ? 1 : 0))
          return { action: step.kind, status: 'succeeded', observationId: token };
      }
      if (Date.now() >= end) throw new Error(lastIssue);
      await sleep(Math.min(200, end - Date.now()), undefined, { signal });
    }
  }

  async execute(step: CommandStep, expected?: Expected, guard?: Guard) {
    const { device, signal } = this;
    if (typeof guard === 'object' && guard.decisionFrame) {
      if (!signal || typeof expected !== 'function' ||
          (step.kind !== 'tap' && step.kind !== 'swipe' && step.kind !== 'back' && step.kind !== 'dismissKeyboard'))
        throw Error('INVALID_STEP');
      const view = guard.decisionFrame;
      await performDecision(device, view, step, signal, expected, guard);
      return { action: step.kind, status: 'succeeded', observationId: observationId(this.identity, view) };
    }
    if (step.kind === 'waitFor') return this.waitFor(step, expected, guard);
    const skills = deviceSkills(device);
    const view = typeof guard === 'object' && guard.inspectFrame
      ? await inspectWhileReading(guard.inspectFrame, () => skills.recoverDevice(signal))
      : await skills.recoverDevice(signal);
    if (typeof guard === 'function') guard(view);
    const id = this.validate(view, expected);
    checkVisualTarget(view, step);
    signal?.throwIfAborted();
    if (step.kind === 'launch' || step.kind === 'switchApp' || step.kind === 'goHome') {
      const launch = step.kind === 'switchApp' ? skills.switchApp : skills.launchApp;
      const targetApp = step.kind === 'goHome'
        ? await skills.goHome?.(signal)
        : await launch(step, typeof guard === 'object' ? guard.launch : undefined, signal);
      if (!targetApp) throw new Error('HOME_UNAVAILABLE');
      const foregroundApp = await verifyForeground(skills.getForegroundApp, targetApp, 10000, signal);
      return {
        action: step.kind,
        status: 'succeeded',
        ...(step.kind === 'goHome' ? {} : { requestedApp: step.app }),
        targetApp,
        foregroundApp,
        foregroundVerified: true,
        observationId: id,
      };
    }
    if (step.kind === 'back') {
      if (step.selector) {
        const node = resolveControl(view, step.selector, false);
        if (!node.navigation) throw new Error('NAVIGATION_BUTTON_REQUIRED');
        await device.perform({ kind: 'tap', selector: step.selector }, view, node, signal);
      } else await skills.goBack(signal);
      return { action: step.kind, status: 'succeeded', observationId: id };
    }
    if (step.kind === 'dismissKeyboard') {
      if (!skills.dismissKeyboard) throw Error('KEYBOARD_UNAVAILABLE');
      await skills.dismissKeyboard(signal);
      return { action: step.kind, status: 'succeeded', observationId: id };
    }
    if (step.kind === 'placeCursor') {
      const editor = resolveControl(view, {}, true);
      const point = pointInView(view, step.point);
      // A clear button or an overlaid suggestion can sit inside an editor.
      if (!containsPoint(editor.bounds, point) || view.controls.some(c => c !== editor &&
          (c.editable || c.clickable === true || /Button|Switch|Toggle/i.test(c.role)) &&
          c.bounds.width <= editor.bounds.width && c.bounds.height <= editor.bounds.height &&
          containsPoint(c.bounds, point))) throw Error('INPUT_TARGET_CHANGED');
      await device.perform({ kind: 'tap', point: step.point }, view, undefined, signal);
      return { action: step.kind, status: 'succeeded', observationId: id };
    }
    if (step.kind === 'editMenu') {
      const { node, selector } = editMenuTarget(view, step.commandName);
      await device.perform({ kind: 'tap', selector }, view, node, signal);
      return { action: step.kind, status: 'succeeded', observationId: id };
    }
    const node =
      'selector' in step ? resolveControl(view, step.selector, step.kind === 'input') : undefined;
    if (step.kind === 'input' && !step.selector.id && !step.selector.label && node?.value === undefined)
      throw Error('INPUT_FOCUS_UNCONFIRMED');
    if (node) visibleCenter(view, node.bounds);
    if (step.kind === 'swipe' && typeof guard === 'object') guard.beforeSwipe?.(view);
    signal?.throwIfAborted();
    const verified = await device.perform(step, view, node, signal,
      typeof guard === 'object' ? guard.verifyAfterDispatchError : undefined);
    if (verified && typeof guard === 'object') guard.commentClosed?.(verified);
    return {
      action: step.kind,
      status: 'succeeded',
      observationId: id,
      ...(verified && { commentPanelClosed: verified.commentPanelClosed, tapPoint: verified.tapPoint }),
      inputVerified: step.kind === 'input' ? true : undefined,
    };
  }

  // Resolve a visual target on the same fresh frame used for the tap. A
  // missing point means the requested state has already been observed.
  async tapWhen(resolve: (view: View) => Point | undefined | Promise<Point | undefined>, verify?: () => Promise<boolean>) {
    const view = await deviceSkills(this.device).recoverDevice(this.signal);
    const point = await resolve(view);
    this.signal?.throwIfAborted();
    if (!point) return false;
    checkVisualTarget(view, { kind: 'tap', point });
    if (![point.x, point.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1))
      throw new Error('COORDINATE_OUT_OF_RANGE');
    await this.device.perform({ kind: 'tap', point }, view, undefined, this.signal, verify);
    return true;
  }

  static settings(device: Device & StepDevice, signal: AbortSignal): Device {
    const skills = deviceSkills(device);
    return {
      observe: () => device.observe(),
      close: () => device.close(),
      async move(...args) {
        await skills.recoverDevice(signal);
        signal.throwIfAborted();
        return device.move(...args);
      },
    };
  }
}

export function executeStep(
  device: StepDevice,
  identity: string,
  step: CommandStep,
  expected?: Expected,
  signal?: AbortSignal,
  guard?: Guard,
) {
  return new ActionExecutor(device, identity, signal).execute(step, expected, guard);
}
