import { setTimeout as sleep } from 'node:timers/promises';
import type { CommentCloseProof } from './comment-panel.js';
import type { Device } from './navigation.js';
import { isTransientObservation, readObservation, reason } from './observation.js';
import {
  checkDeviceLock, matchingControls, observationId, resolveControl, screenAvailable, visibleCenter,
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
  launch?: (targetApp: string) => void;
  commentClosed?: (proof: CommentCloseProof) => void;
  beforeSwipe?: (view: View) => void;
  verifyAfterDispatchError?: () => Promise<boolean>;
};
type Guard = ((view: View) => void) | Hooks;

export class ActionExecutor {
  constructor(
    private readonly device: StepDevice,
    private readonly identity: string,
    private readonly signal?: AbortSignal,
  ) {}

  // A recording, selector or observation token can narrow where an action is
  // allowed, but can never authorize writing to an otherwise blocked screen.
  private async actionView() {
    const { device, signal } = this;
    const view = await readObservation(async () => {
      await checkDeviceLock(device);
      signal?.throwIfAborted();
      return device.snapshot();
    }, signal);
    screenAvailable(view);
    return view;
  }

  private validate(view: View, expected?: Expected) {
    const id = observationId(this.identity, view);
    if (typeof expected === 'function') expected(view);
    else if (expected && expected !== id) throw new Error('STALE_OBSERVATION');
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
      if (current) {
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
    if (step.kind === 'waitFor') return this.waitFor(step, expected, guard);
    const view = await this.actionView();
    if (typeof guard === 'function') guard(view);
    const id = this.validate(view, expected);
    signal?.throwIfAborted();
    if (step.kind === 'launch' || step.kind === 'goHome') {
      const targetApp = step.kind === 'launch'
        ? await device.launch(step, typeof guard === 'object' ? guard.launch : undefined, signal)
        : await device.goHome?.(signal);
      if (!targetApp) throw new Error('HOME_UNAVAILABLE');
      const foregroundApp = await verifyForeground(() => device.foregroundApp(), targetApp, 10000, signal);
      return {
        action: step.kind,
        status: 'succeeded',
        ...(step.kind === 'launch' ? { requestedApp: step.app } : {}),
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
      } else await device.back();
      return { action: step.kind, status: 'succeeded', observationId: id };
    }
    const node =
      'selector' in step ? resolveControl(view, step.selector, step.kind === 'input') : undefined;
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
  async tapWhen(resolve: (view: View) => Point | undefined, verify: () => Promise<boolean>) {
    const view = await this.actionView();
    const point = resolve(view);
    this.signal?.throwIfAborted();
    if (!point) return false;
    if (![point.x, point.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1))
      throw new Error('COORDINATE_OUT_OF_RANGE');
    await this.device.perform({ kind: 'tap', point }, view, undefined, this.signal, verify);
    return true;
  }

  static settings(device: Device & StepDevice, identity: string, signal: AbortSignal): Device {
    const executor = new ActionExecutor(device, identity, signal);
    return {
      observe: () => device.observe(),
      close: () => device.close(),
      async move(...args) {
        await executor.actionView();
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
