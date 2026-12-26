import type { ActionConstraints } from '../../shared/runs.js';
import type { Decide } from '../../ai/loop/protocol.js';
import { impacts, type Impact } from '../../execution/intent.js';
import { object } from '../../shared/validation.js';
import { ServiceError } from '../../storage/run-store.js';

const modes = ['observe', 'read', 'operate'] as const;
export function chatConstraints(input: unknown, prior?: ActionConstraints): ActionConstraints | undefined {
  if (input === undefined) return prior;
  if (!object(input) || Object.keys(input).some(key => !['mode', 'forbiddenEffects'].includes(key)) ||
      (input.mode !== undefined && !modes.some(mode => mode === input.mode)) ||
      (input.forbiddenEffects !== undefined && (!Array.isArray(input.forbiddenEffects) ||
        new Set(input.forbiddenEffects).size !== input.forbiddenEffects.length ||
        input.forbiddenEffects.some(effect => !impacts.includes(effect)))))
    throw new ServiceError(422, 'INVALID_ACTION_CONSTRAINTS');
  const mode = modes.find(mode => mode === prior?.mode || mode === input.mode);
  const denied = (input.forbiddenEffects ?? []) as Impact[];
  const forbiddenEffects = [...new Set([...(prior?.forbiddenEffects ?? []), ...denied])];
  return { ...(mode && { mode }), ...(forbiddenEffects.length && { forbiddenEffects }) };
}

// Count provider attempts across classification, planning, location and review.
// Reobserving the device does not reset a provider's consecutive failures.
export function chatBudget(limit: number) {
  let attempts = 0, failures = 0;
  const usage = { intent: 0, planning: 0, perception: 0, review: 0, retries: 0 };
  return {
    get used() { return attempts; },
    get exhausted() { return attempts >= limit; },
    get usage() { return { ...usage }; },
    wrap(invoke: Decide): Decide {
      const decide: Decide = async (messages, tools, deadline, count, options) => {
        const available = () => {
          if (attempts >= limit) throw Error('MODEL_CALL_BUDGET');
          if (failures >= 6) throw Error('MODEL_RETRY_BUDGET');
        };
        available();
        const phase = tools[0]?.function.name === 'classify_intent' ? 'intent'
          : options?.reviewAttempt ? 'review' : tools.length ? 'planning' : 'perception';
        let retried = false;
        const reply = await invoke(messages, tools, deadline, () => {
          available();
          attempts++;
          failures++;
          usage[phase]++;
          if (retried) usage.retries++;
          retried = true;
          count();
        }, options);
        failures = 0;
        return reply;
      };
      decide.contextBytes = invoke.contextBytes;
      return decide;
    },
  };
}
