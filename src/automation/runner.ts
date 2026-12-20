import type { Decide } from '../ai/loop/protocol.js';
import { runAgent } from '../ai/agent/agent.js';
import {
  compileBluetoothStep, completeBluetoothTrip, isBluetoothMarker, roundTrip, type Device,
} from '../features/bluetooth/navigation.js';
import { compileGuardedStep, executeGuardedStep, isGuardedAction } from './recording/recording.js';
import { compileStep, executeScriptStep } from './scripts/compiler.js';
import { isScriptPlatform, readScriptEnvelope, resolveScriptTarget } from './scripts/document.js';
import { object } from '../shared/validation.js';
import { reason } from '../execution/observation.js';
import type { ScreenTextRecognizer } from '../perception/ocr/text.js';
import { ActionExecutor } from '../execution/executor.js';
import type { StepDevice } from '../execution/step-model.js';
import { runTask, type Task } from './tasks/task.js';
import type { Platform } from '../devices/types.js';

export type Progress = (event: {
  kind: 'action' | 'step' | 'evidence';
  name: string;
  status?: string;
  phase?: string;
  bluetooth?: boolean;
}) => void;

type ScriptStep = { index: number; action: string } & (
  | { kind: 'plain'; command: Awaited<ReturnType<typeof compileStep>> }
  | { kind: 'guarded'; command: Awaited<ReturnType<typeof compileGuardedStep>> }
);
type BluetoothStep = ReturnType<typeof compileBluetoothStep>;
type Segment = { kind: 'general'; steps: ScriptStep[] } | { kind: 'bluetooth'; steps: BluetoothStep[] };
export type PortableStep = Record<string, unknown> & { action: string };

function invalidStep(index: number, error: unknown) {
  return new Error('INVALID_SCRIPT_STEP: ' + index + ' ' + reason(error));
}

export async function compileScript(raw: unknown, platform: Platform) {
  return (await prepareScript(raw, platform)).script;
}

// Resolve targets and platform variants once. A chat recording must be
// self-contained even when the source script or skill is changed later.
export async function prepareScript(raw: unknown, platform: Platform) {
  const source = readScriptEnvelope(raw);
  if (source.platform !== undefined && source.platform !== platform)
    throw Error('SCRIPT_PLATFORM_MISMATCH');
  const selected = source.steps.flatMap((step, position) => {
    const index = position + 1;
    try {
      if (!object(step)) throw Error('INVALID_STEP');
      const { target, platforms, inApp, reading, screen, ...command } = step;
      if (command.action === 'recentApps' && (target !== undefined || reading !== undefined ||
          screen !== undefined || command.observation !== undefined)) throw Error('INVALID_STEP');
      if (platforms !== undefined) {
        if (!Array.isArray(platforms) || !platforms.length || !platforms.every(isScriptPlatform))
          throw Error('INVALID_STEP_PLATFORMS');
        if (!platforms.includes(platform)) return [];
      }
      const guards = {
        ...(inApp !== undefined && { inApp }),
        ...(reading !== undefined && { reading }),
        ...(screen !== undefined && { screen }),
      };
      const guarded = Object.keys(guards).length > 0;
      const bluetooth = command.action === 'route' || (command.action === 'waitFor' &&
        isBluetoothMarker(target) && !Object.hasOwn(source.targets ?? {}, target));
      const resolved = bluetooth && target !== undefined ? { ...command, target }
        : resolveScriptTarget(command, target, source.targets, platform);
      const { action, ...options } = resolved;
      if (typeof action !== 'string') throw Error('INVALID_STEP');
      const launch = !guarded && action === 'launchApp' && options.app === 'settings' &&
        Object.keys(options).length === 1;
      return [{ index, command: { action, ...options }, guards: guarded ? guards : undefined, bluetooth, launch }];
    } catch (error) {
      throw invalidStep(index, error);
    }
  });
  if (!selected.length) throw Error('EMPTY_PLATFORM_SCRIPT');
  const recording: PortableStep[] = selected.map(({ command, guards }) => ({ ...command, ...guards }));
  const segments: Segment[] = [];
  for (let i = 0; i < selected.length; i++) {
    const { index, command, guards, bluetooth, launch } = selected[i];
    try {
      const last = segments.at(-1);
      // A standalone launch of Settings is a regular foreground action.
      // A launch just before a page marker belongs to that round trip.
      if (bluetooth || (launch && selected[i + 1]?.bluetooth)) {
        if (guards) throw Error('INVALID_BLUETOOTH_STEP');
        const step = compileBluetoothStep(command, index);
        if (last?.kind === 'bluetooth' && !completeBluetoothTrip(last.steps))
          last.steps.push(step);
        else segments.push({ kind: 'bluetooth', steps: [step] });
        continue;
      }
      const steps: ScriptStep[] = last?.kind === 'general' ? last.steps : [];
      if (!steps.length) segments.push({ kind: 'general', steps });
      if (guards || isGuardedAction(command.action)) {
        const guarded = await compileGuardedStep(command, platform, guards);
        steps.push({ index, kind: 'guarded', action: guarded.step?.kind ?? guarded.action, command: guarded });
      } else {
        const plain = await compileStep(command, platform);
        steps.push({ index, kind: 'plain', action: plain.step.kind, command: plain });
      }
    } catch (error) {
      throw invalidStep(index, error);
    }
  }
  const first = segments[0];
  if (segments.length === 1) {
    const script = first.kind === 'bluetooth'
      ? { ...first, mode: 'settings' } as const
      : { ...first, mode: 'foreground' } as const;
    return { script, recording };
  }
  for (const segment of segments)
    if (segment.kind === 'bluetooth' && !completeBluetoothTrip(segment.steps))
      throw invalidStep(segment.steps[0].index, Error('INVALID_BLUETOOTH_STEP'));
  const steps = segments.flatMap<ScriptStep | BluetoothStep>(segment => segment.steps);
  const script = { kind: 'mixed', mode: 'foreground', segments, steps } as const;
  return { script, recording };
}

async function runScript(
  device: StepDevice,
  identity: string,
  commands: ScriptStep[],
  signal: AbortSignal,
  progress: Progress,
  recognizeText?: ScreenTextRecognizer,
) {
  const steps: { index: number; action: string; status: string; durationMs: number; error?: string }[] = [];
  for (const step of commands) {
    const { index, action } = step;
    const started = performance.now();
    try {
      if (step.kind === 'guarded')
        await executeGuardedStep(device, identity, step.command, signal, recognizeText);
      else await executeScriptStep(device, identity, step.command, signal);
    } catch (error) {
      const code = reason(error);
      const failure = signal.aborted && code !== 'ACTION_OUTCOME_UNKNOWN' ? 'CANCELLED' : code;
      progress({ kind: 'step', name: action, status: failure });
      steps.push({
        index,
        action,
        status: 'failed',
        durationMs: Math.round(performance.now() - started),
        error: failure,
      });
      return { status: 'failed', reason: failure, failedStep: index, steps };
    }
    progress({ kind: 'step', name: action, status: 'succeeded' });
    steps.push({ index, action, status: 'succeeded', durationMs: Math.round(performance.now() - started) });
  }
  return { status: 'succeeded', steps };
}

export async function executeRound(
  device: StepDevice & Device,
  identity: string,
  plan: {
    script?: Awaited<ReturnType<typeof compileScript>>;
    task?: Task;
    decide?: Decide;
    vision?: boolean;
    recognizeText?: ScreenTextRecognizer;
  },
  signal: AbortSignal,
  progress: Progress = () => {},
) {
  signal.throwIfAborted();
  if (plan.decide && plan.task)
    return runTask(device, identity, plan.task, plan.decide, !!plan.vision, signal, progress);
  if (plan.decide)
    return runAgent(ActionExecutor.settings(device, signal), plan.decide, undefined, signal, progress);
  if (plan.script?.kind === 'bluetooth')
    return roundTrip(ActionExecutor.settings(device, signal), plan.script.steps, signal, progress);
  if (plan.script?.kind === 'general')
    return runScript(device, identity, plan.script.steps, signal, progress, plan.recognizeText);
  if (plan.script?.kind === 'mixed') {
    const steps: Awaited<ReturnType<typeof runScript>>['steps'] = [];
    let final: boolean | undefined;
    for (const segment of plan.script.segments) {
      signal.throwIfAborted();
      const result = segment.kind === 'bluetooth'
        ? await roundTrip(ActionExecutor.settings(device, signal), segment.steps, signal, progress)
        : await runScript(device, identity, segment.steps, signal, progress, plan.recognizeText);
      steps.push(...result.steps);
      if (result.status !== 'succeeded') return { ...result, steps };
      if ('final' in result && typeof result.final === 'boolean') final = result.final;
    }
    return { status: 'succeeded', steps, final };
  }
  throw new Error('MISSING_TASK_OR_SCRIPT');
}
