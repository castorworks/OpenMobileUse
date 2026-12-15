import { setTimeout as sleep } from 'node:timers/promises';
import { ActionExecutor } from '../../execution/executor.js';
import { compileCommandStep } from '../../execution/steps.js';
import { isTargetUnavailable, isTransientObservation, reason } from '../../execution/observation.js';
import {
  guardObservation,
  matchingControls,
  type Control,
  type StepDevice,
  type View,
} from '../../execution/step-model.js';
import type { Platform } from '../../devices/types.js';
import { object } from '../../shared/validation.js';

export async function compileStep(raw: unknown, platform: Platform) {
  if (!object(raw) || typeof raw.action !== 'string') throw new Error('INVALID_STEP');
  const { action, ...options } = raw;
  return compileCommandStep(action, options, platform);
}
export async function executeScriptStep(
  device: StepDevice,
  identity: string,
  command: Awaited<ReturnType<typeof compileStep>>,
  signal: AbortSignal,
) {
  const { step, observation } = command;
  const executor = new ActionExecutor(device, identity, signal);
  const selector = 'selector' in step && step.selector;
  if (observation || step.kind === 'waitFor' || !selector || !(selector.id || selector.label))
    return executor.execute(step, observation);

  let samePage: ((view: View) => void) | undefined;
  let original: Control | undefined;
  const validate = (view: View) => {
    if (samePage) samePage(view);
    else samePage = guardObservation(identity, view, { kind: 'check' });
    const hits = matchingControls(view, selector);
    if (hits.length !== 1) return;
    const [target] = hits;
    if (
      original &&
      (target.id !== original.id ||
        target.role !== original.role ||
        target.checked !== original.checked ||
        (original.labels[0] && !target.labels.includes(original.labels[0])) ||
        (step.kind === 'input' && target.value !== original.value))
    )
      throw Error('STALE_OBSERVATION');
    original ??= target;
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await executor.execute(step, validate);
    } catch (error) {
      const code = reason(error);
      if (!samePage || attempt === 3 || (!isTargetUnavailable(code) && !isTransientObservation(code)))
        throw error;
      await sleep(200, undefined, { signal });
    }
  }
}
