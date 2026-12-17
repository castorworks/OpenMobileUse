import type { ConversationSkills } from '../../ai/conversation/skills.js';
import { executeRound, prepareScript, type PortableStep, type Progress } from '../../automation/runner.js';
import { reason } from '../../execution/observation.js';
import { activeTaskDevice } from '../../skills/readiness.js';
import { completeBluetoothTrip } from '../../features/bluetooth/navigation.js';
import type { ServiceDevice } from '../devices/drivers.js';
import { json, type LiveRun, type RunResources, type ServicePrincipal } from './contracts.js';
import type { RunResults } from './results.js';

// Keep the driver as the receiver. Both Settings navigation and foreground
// commands use this run's existing session, transport lock and dispatch guard.
export function workflowDevice(device: ServiceDevice, check: () => void, preview?: () => Promise<unknown>): ServiceDevice {
  const watch = <A extends unknown[], R>(operation: (...args: A) => Promise<R>) => async (...args: A) => {
    check();
    const result = await operation(...args);
    await preview?.();
    return result;
  };
  return {
    screen: device.screen,
    dismissKeyboard: device.dismissKeyboard && watch(device.dismissKeyboard.bind(device)),
    listApps: device.listApps?.bind(device),
    isLocked: device.isLocked?.bind(device),
    snapshot: device.snapshot.bind(device), screenshot: device.screenshot.bind(device),
    foregroundApp: device.foregroundApp.bind(device), observe: device.observe.bind(device),
    close: device.close.bind(device), launch: watch(device.launch.bind(device)),
    perform: watch(device.perform.bind(device)), back: watch(device.back.bind(device)),
    goHome: device.goHome && watch(device.goHome.bind(device)),
    move: watch(device.move.bind(device)),
  };
}

type WorkflowOptions = {
  run: LiveRun;
  resources: RunResources;
  results: RunResults;
  check(): void;
  progress: Progress;
  preview?: () => Promise<unknown>;
  recording?: { remaining(): number; confirm(steps: PortableStep[]): void };
};

export function conversationSkills(options: WorkflowOptions): ConversationSkills | undefined {
  const { run, resources, results, check, progress, preview, recording } = options;
  if (!resources.chatSkills) return;
  const { row, platform, device } = run;
  const principal = json<ServicePrincipal>(row.principal);
  // Never retain a grant across awaits. Reading scripts can be revoked
  // independently of the permission to continue chatting with the device.
  const current = () => {
    check();
    return resources.chatSkills?.(principal, platform);
  };
  return {
    async discover(query) {
      const source = current();
      if (!source) return [];
      const offered = await source.discover(query);
      return current() ? offered : [];
    },
    async run(candidate, bounded, verify, protect) {
      const signal = AbortSignal.any([run.signal, bounded]);
      const authorized = () => {
        signal.throwIfAborted();
        const source = current();
        if (!source) throw Error('FORBIDDEN');
        return source;
      };
      try {
        const raw = await authorized().resolve(candidate);
        authorized();
        const { script, recording: steps } = await prepareScript(raw, platform);
        if (script.kind === 'bluetooth' && !completeBluetoothTrip(script.steps)) throw Error('INVALID_BLUETOOTH_STEP');
        // Leave room for the final check that records the chat's answer.
        if (recording && recording.remaining() <= steps.length) throw Error('RECORDING_FULL');
        if (recording && steps.some(step => step.observation !== undefined)) throw Error('INVALID_SKILL');
        authorized();
        await verify();
        authorized();
        const watched = activeTaskDevice(workflowDevice(device, authorized, preview), platform, signal);
        const result = await executeRound(
          protect ? protect(watched) : watched, platform + ':' + row.deviceId, { script }, signal, progress,
        );
        if ('steps' in result) results.roundSteps(row.id, result.steps);
        if (result.status !== 'succeeded')
          throw Error(('reason' in result && result.reason) || 'SKILL_FAILED');
        authorized();
        recording?.confirm(steps);
        return { steps: steps.length, ...('final' in result && { bluetooth: result.final }) };
      } catch (error) {
        const code = reason(error);
        if (code !== 'ACTION_OUTCOME_UNKNOWN') signal.throwIfAborted();
        throw Error(code.length <= 80 ? code : 'SKILL_FAILED');
      }
    },
  };
}
