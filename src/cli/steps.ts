import { parseArgs } from 'node:util';
import { checkStepArguments, isStepKind, stepArgumentTypes, validateStep, type StepArgument } from '../execution/steps.js';

export const stepUsage = `omu tap --device <platform:id> (--id <id> | --label <label>) [--role <role>]
omu tap --device <platform:id> --x <0..1> --y <0..1>
omu longPress --device <platform:id> --x <0..1> --y <0..1> --observation <observationId>
omu doubleTap --device <platform:id> --x <0..1> --y <0..1> --observation <observationId>
omu drag --device <platform:id> --from-x <x> --from-y <y> --to-x <x> --to-y <y> --observation <observationId>
omu placeCursor --device <platform:id> --x <0..1> --y <0..1> --observation <observationId>
omu editMenu --device <platform:id> --command-name <selectAll|copy|cut|paste> --observation <observationId>
omu swipe --device <platform:id> --from-x <x> --from-y <y> --to-x <x> --to-y <y> [--duration-ms 400]
omu input --device <platform:id> [--id <id> | --label <label>] [--role <role>] (--text <text> | --stdin) [--replace]
omu launch --device <platform:id> --app <settings|package-or-bundle-id> [--ability <name>] [--module <name>]
omu goHome --device <platform:id>
omu recentApps --device <platform:id>
omu switchApp --device <platform:id> --app <package-or-bundle-id>
omu dismissKeyboard --device <platform:id>
omu back --device <platform:id> [--id <navigation-control> | --label <name>] [--role <role>]
omu waitFor --device <platform:id> (--id <id> | --label <name>) [--role <role>] [--state visible|hidden] [--timeout-ms 5000]`;
export const stepUsageNotes = `For repeated Android ids, tap and waitFor accept --id <id> --role <role> --within <card label> [--card-x <0..1> --card-y <0..1>].
--ability and --module are Harmony-only. All commands accept [--observation <observationId>] [--json].`;
export const stepHelp = `${stepUsage}\n${stepUsageNotes}`;

const cliArgumentNames: Partial<Record<string, StepArgument>> = {
  'from-x': 'fromX',
  'from-y': 'fromY',
  'to-x': 'toX',
  'to-y': 'toY',
  'duration-ms': 'durationMs',
  'command-name': 'commandName',
  'timeout-ms': 'timeoutMs',
  'card-x': 'cardX',
  'card-y': 'cardY',
};

export async function readStepArguments(kind: string, args: string[], stdin: () => Promise<string>, act = false) {
  const str = { type: 'string' } as const,
    flag = { type: 'boolean' } as const;
  const {
    values: { device, stdin: useStdin, json: _json, ref, ...values },
  } = parseArgs({
    args,
    options: {
      device: str,
      ref: str,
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
      'command-name': str,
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
  if (act && !values.observation) throw Error('OBSERVATION_REQUIRED');
  if (ref !== undefined && (!act || !/^e[1-9]\d*-[0-9a-f]{8}$/.test(ref) ||
      !['tap', 'input'].includes(kind) || Object.keys(options).some(k => !['observation', 'text', 'replace'].includes(k))))
    throw Error('INVALID_CONTROL_REF');
  if (!device) throw new Error('INVALID_DEVICE_OR_OBSERVATION');
  if (useStdin) {
    if (values.text !== undefined) throw new Error('SPECIFY_TEXT_OR_STDIN');
    options.text = await stdin();
  }
  return { device, options, kind, ref };
}

export async function parseStep(kind: string, args: string[], stdin: () => Promise<string>) {
  const { device, options, kind: stepKind } = await readStepArguments(kind, args, stdin);
  const prefix = device.indexOf(':');
  const platform = prefix === -1 ? undefined : device.slice(0, prefix);
  return { ...validateStep(stepKind, options, platform), device };
}
