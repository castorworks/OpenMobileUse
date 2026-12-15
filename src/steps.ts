import { parseArgs } from 'node:util';
import type { Platform } from './host.js';
import { isAppIdentifier, type CommandStep, type LaunchStep, type Selector } from './step-model.js';

// Keep legacy imports stable as consumers move to the model and executor.
export * from './step-model.js';
export { AppNotForeground, executeStep, verifyForeground } from './action-executor.js';

export const stepUsage = `omu tap --device <platform:id> (--id <id> | --label <label>) [--role <role>]
omu tap --device <platform:id> --x <0..1> --y <0..1>
omu swipe --device <platform:id> --from-x <x> --from-y <y> --to-x <x> --to-y <y> [--duration-ms 400]
omu input --device <platform:id> [--id <id> | --label <label>] [--role <role>] (--text <text> | --stdin) [--replace]
omu launch --device <platform:id> --app <settings|package-or-bundle-id> [--ability <name>] [--module <name>]
omu goHome --device <platform:id>
omu back --device <platform:id> [--id <navigation-control> | --label <name>] [--role <role>]
omu waitFor --device <platform:id> (--id <id> | --label <name>) [--role <role>] [--state visible|hidden] [--timeout-ms 5000]`;
export const stepUsageNotes = `For repeated Android ids, tap and waitFor accept --id <id> --role <role> --within <card label> [--card-x <0..1> --card-y <0..1>].
--ability and --module are Harmony-only. All commands accept [--observation <observationId>] [--json].`;
export const stepHelp = `${stepUsage}\n${stepUsageNotes}`;
const stepArgumentTypes = {
  id: 'string',
  label: 'string',
  role: 'string',
  within: 'string',
  cardX: 'number',
  cardY: 'number',
  app: 'string',
  ability: 'string',
  module: 'string',
  text: 'string',
  state: 'string',
  observation: 'string',
  replace: 'boolean',
  x: 'number',
  y: 'number',
  fromX: 'number',
  fromY: 'number',
  toX: 'number',
  toY: 'number',
  durationMs: 'number',
  timeoutMs: 'number',
} as const;
type ArgumentTypes = { string: string; boolean: boolean; number: number };
type StepArgument = keyof typeof stepArgumentTypes;
type StepArguments = {
  [K in StepArgument]?: ArgumentTypes[(typeof stepArgumentTypes)[K]];
};
const stepArguments: Record<CommandStep['kind'], readonly StepArgument[]> = {
  tap: ['id', 'label', 'role', 'x', 'y', 'within', 'cardX', 'cardY'],
  input: ['id', 'label', 'role', 'text', 'replace'],
  swipe: ['fromX', 'fromY', 'toX', 'toY', 'durationMs'],
  waitFor: ['id', 'label', 'role', 'state', 'timeoutMs', 'within', 'cardX', 'cardY'],
  back: ['id', 'label', 'role'],
  goHome: [],
  launch: ['app', 'ability', 'module'],
};
type StepKind = CommandStep['kind'];

function isStepKind(kind: string): kind is StepKind {
  return Object.hasOwn(stepArguments, kind);
}

function checkStepArguments(kind: StepKind, options: Record<string, unknown>) {
  const allowed: readonly string[] = stepArguments[kind];
  if (Object.keys(options).some((key) => key !== 'observation' && !allowed.includes(key)))
    throw new Error('OPTION_NOT_SUPPORTED_FOR_STEP');
}

export function compileCommandStep(action: string, options: Record<string, unknown>, platform: Platform) {
  const kind = action === 'launchApp' ? 'launch' : action;
  if (!isStepKind(kind)) throw new Error('UNKNOWN_STEP');
  for (const [key, value] of Object.entries(options)) {
    if (
      !Object.hasOwn(stepArgumentTypes, key) ||
      typeof value !== stepArgumentTypes[key as StepArgument] ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (key === 'replace' && kind !== 'input')
    )
      throw new Error('INVALID_STEP_ARGUMENT');
  }
  checkStepArguments(kind, options);
  return validateStep(kind, options, platform);
}

function validateStep(
  kind: StepKind,
  v: StepArguments,
  platform: string | undefined,
): { step: CommandStep; observation?: string } {
  const observation = v.observation;
  if (observation !== undefined && !/^[a-f0-9]{64}$/.test(observation))
    throw new Error('INVALID_DEVICE_OR_OBSERVATION');
  if (kind === 'goHome') {
    if (platform !== 'android') throw Error('HOME_UNAVAILABLE');
    return { step: { kind }, observation };
  }
  if (kind === 'launch') {
    if (!v.app || !isAppIdentifier(v.app)) throw new Error('INVALID_APP_ID');
    for (const name of [v.ability, v.module]) {
      if (name !== undefined && (platform !== 'harmony' || !isAppIdentifier(name)))
        throw new Error('INVALID_HARMONY_ENTRY');
    }
    const step: LaunchStep = { kind, app: v.app, ability: v.ability, module: v.module };
    return { step, observation };
  }
  const selector: Selector = { id: v.id, label: v.label, role: v.role };
  if ([v.id, v.label, v.role].includes('') || (v.id !== undefined && v.label !== undefined))
    throw new Error('INVALID_SELECTOR');
  function coordinate(value: number | undefined) {
    if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1)
      throw new Error('COORDINATE_OUT_OF_RANGE');
    return value;
  }
  if (v.within !== undefined || v.cardX !== undefined || v.cardY !== undefined) {
    if (platform !== 'android' || !v.within?.trim() || !v.id || !v.role ||
      (v.cardX === undefined) !== (v.cardY === undefined)) throw Error('INVALID_SELECTOR');
    selector.within = v.within;
    if (v.cardX !== undefined) {
      selector.cardX = coordinate(v.cardX);
      selector.cardY = coordinate(v.cardY);
    }
  }
  let step: CommandStep;
  if (kind === 'back') {
    const specified = !!(selector.id || selector.label);
    if (platform === 'ios' ? !specified : specified || selector.role)
      throw new Error('BACK_REQUIRES_IOS_NAVIGATION_SELECTOR_ONLY');
    step = { kind, selector: specified ? selector : undefined };
    return { step, observation };
  }
  if (kind === 'waitFor') {
    const state = v.state ?? 'visible',
      timeoutMs = v.timeoutMs ?? 5000;
    if (
      (!selector.id && !selector.label) ||
      (state !== 'visible' && state !== 'hidden') ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 60000
    )
      throw new Error('INVALID_WAIT');
    step = { kind, selector, state, timeoutMs };
    return { step, observation };
  }
  if (kind === 'swipe') {
    const from = { x: coordinate(v.fromX), y: coordinate(v.fromY) },
      to = { x: coordinate(v.toX), y: coordinate(v.toY) };
    const duration = v.durationMs ?? 400;
    if (
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > 10000 ||
      (from.x === to.x && from.y === to.y)
    )
      throw new Error('INVALID_SWIPE');
    step = { kind, from, to, duration };
  } else if (kind === 'tap') {
    if (v.x !== undefined || v.y !== undefined) {
      if (v.id || v.label || v.role) throw new Error('MIXED_TAP_TARGET');
      step = { kind, point: { x: coordinate(v.x), y: coordinate(v.y) } };
    } else {
      if (!v.id && !v.label) throw new Error('MISSING_TAP_TARGET');
      step = { kind, selector };
    }
  } else if (kind === 'input') {
    if (v.text === undefined) throw new Error('SPECIFY_TEXT_OR_STDIN');
    const text = v.text;
    if (text.includes('\0') || (!text && !v.replace)) throw new Error('INVALID_INPUT_TEXT');
    step = { kind, selector, text, replace: !!v.replace };
  } else throw new Error(stepHelp);
  return { step, observation };
}

const cliArgumentNames: Partial<Record<string, StepArgument>> = {
  'from-x': 'fromX',
  'from-y': 'fromY',
  'to-x': 'toX',
  'to-y': 'toY',
  'duration-ms': 'durationMs',
  'timeout-ms': 'timeoutMs',
  'card-x': 'cardX',
  'card-y': 'cardY',
};

export async function readStepArguments(kind: string, args: string[], stdin: () => Promise<string>) {
  const str = { type: 'string' } as const,
    flag = { type: 'boolean' } as const;
  const {
    values: { device, stdin: useStdin, json: _json, ...values },
  } = parseArgs({
    args,
    options: {
      device: str,
      observation: str,
      json: flag,
      id: str,
      label: str,
      role: str,
      within: str,
      'card-x': str,
      'card-y': str,
      x: str,
      y: str,
      'from-x': str,
      'from-y': str,
      'to-x': str,
      'to-y': str,
      'duration-ms': str,
      text: str,
      stdin: flag,
      replace: flag,
      app: str,
      ability: str,
      module: str,
      state: str,
      'timeout-ms': str,
    },
  });
  if (!isStepKind(kind)) throw new Error(stepHelp);
  if (useStdin !== undefined && kind !== 'input') throw new Error('OPTION_NOT_SUPPORTED_FOR_STEP');
  const options = Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const key = cliArgumentNames[name] ?? name;
      const type = stepArgumentTypes[key as StepArgument];
      if (type === 'number' && typeof value === 'string')
        return [key, value.trim() ? Number(value) : NaN];
      return [key, value];
    }),
  );
  checkStepArguments(kind, options);
  if (!device) throw new Error('INVALID_DEVICE_OR_OBSERVATION');
  if (useStdin) {
    if (values.text !== undefined) throw new Error('SPECIFY_TEXT_OR_STDIN');
    options.text = await stdin();
  }
  return { device, options, kind };
}

export async function parseStep(kind: string, args: string[], stdin: () => Promise<string>) {
  const { device, options, kind: stepKind } = await readStepArguments(kind, args, stdin);
  const prefix = device.indexOf(':');
  const platform = prefix === -1 ? undefined : device.slice(0, prefix);
  return { ...validateStep(stepKind, options, platform), device };
}
