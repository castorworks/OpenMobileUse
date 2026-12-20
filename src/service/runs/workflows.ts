import type { ConversationSkills } from '../../ai/conversation/skills.js';
import { executeRound, prepareScript, type PortableStep, type Progress } from '../../automation/runner.js';
import { reason } from '../../execution/observation.js';
import { anonymousInput, observationId, uniqueSelector } from '../../execution/step-model.js';
import { isGestureSkill } from '../../automation/workflows/parameters.js';
import { scriptName, type SkillInvocation } from '../../automation/workflows/discovery.js';
import { recordStep } from '../../automation/recording/step.js';
import { isPhoneOperation } from '../../automation/scripts/phone-operations.js';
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
    focusedInput: device.focusedInput && {
      locate: device.focusedInput.locate?.bind(device.focusedInput),
      read: device.focusedInput.read.bind(device.focusedInput),
      insert: watch(device.focusedInput.insert.bind(device.focusedInput)),
    },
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
  local?: SkillInvocation;
  recording?: { remaining(): number; confirm(steps: PortableStep[]): void };
};

// A saved handoff may be invoked by script name or inside a custom
// workflow. Identify it before the first model observation or preview.
// Re-resolve the revision and recheck the grant at dispatch as usual.
export async function localHandoff(run: LiveRun, resources: RunResources, query: string, direct?: SkillInvocation) {
  if (direct?.id.startsWith('omu.')) return direct.id === 'omu.handoff-text' ? direct : undefined;
  const name = !direct && scriptName(query);
  if (!direct && !name) return;
  if (name && /^script:/i.test(name) &&
      !/^(?:运行\s*|run\s+)script:[a-f0-9-]{36}[。.!！]?$/i.test(query.trim())) return;
  const source = resources.chatSkills?.(json<ServicePrincipal>(run.row.principal), run.platform);
  if (!source) return;
  const [item, other] = await source.discover(query);
  if (!item || other || (direct ? item.id !== direct.id || item.version !== direct.version : !item.id.startsWith('script:')))
    return;
  const { recording } = await prepareScript(await source.resolve(item), run.platform);
  if (recording.some(s => s.action === 'handoffText')) return { id: item.id, version: item.version };
}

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
    local: options.local,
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
        const observed = await verify();
        authorized();
        const session = workflowDevice(device, authorized, preview);
        const lastAction = steps.at(-1)?.action;
        const operation = steps.length === 1 && candidate.id.startsWith('omu.') &&
          (isPhoneOperation(lastAction) || lastAction === 'recentApps');
        let switched: string | undefined;
        if (operation && observed) {
          const snapshot = session.snapshot;
          const original = observationId(row.deviceId, observed);
          let first = true;
          // Bind the first read to the decision. Later reads may reflect
          // scrolling, changes to a form, or a verified app transition.
          session.snapshot = async () => {
            const view = await snapshot();
            if (first && (original !== observationId(row.deviceId, view) ||
                observed.windowIdentity !== view.windowIdentity ||
                observed.focusedEditorIdentity !== view.focusedEditorIdentity)) throw Error('STALE_OBSERVATION');
            first = false;
            return view;
          };
          if (lastAction === 'switchByName') {
            const foreground = session.foregroundApp;
            session.foregroundApp = async () => switched = await foreground();
          } else if (recording && lastAction !== 'recentApps') {
            steps[0] = recordStep(observed, steps[0]);
          }
        }
        const gesture = isGestureSkill(candidate.id);
        const menu = candidate.id === 'omu.edit-menu';
        const edit = ['omu.append-text', 'omu.replace-text', 'omu.clear-text'].includes(candidate.id);
        if (gesture || menu || edit) {
          // Bind the final dispatch to the very same screen the user/model
          // targeted, even if an overlay appears after the verification read.
          const perform = session.perform;
          const original = observed && observationId(row.deviceId, observed);
          session.perform = async (step, view, node, signal, verify) => {
            if (observed && (original !== observationId(row.deviceId, view) ||
                observed.windowIdentity !== view.windowIdentity ||
                observed.focusedEditorIdentity !== view.focusedEditorIdentity)) throw Error('STALE_OBSERVATION');
            if (recording) {
              if (step.kind === 'input' && node) {
                const selector = uniqueSelector(view, node, false) ?? anonymousInput(view, node);
                if (!selector) throw Error('AMBIGUOUS_ELEMENT');
                steps[0] = recordStep(view, { ...steps[0], ...selector }, node);
              } else steps[0] = recordStep(view, steps[0]);
            }
            return perform(step, view, node, signal, verify);
          };
        }
        // Only a final Home action proves the workflow's destination. The
        // executor must also verify the driver's app ID before we return it.
        let home: string | undefined;
        const goHome = session.goHome;
        if (goHome && lastAction === 'goHome') {
          session.goHome = async signal => {
            home = await goHome(signal);
            return home;
          };
        }
        const watched = activeTaskDevice(session, platform, signal);
        const result = await executeRound(
          protect ? protect(watched) : watched, platform + ':' + row.deviceId, { script }, signal, progress,
        );
        if ('steps' in result) results.roundSteps(row.id, result.steps);
        if (result.status !== 'succeeded')
          throw Error(('reason' in result && result.reason) || 'SKILL_FAILED');
        authorized();
        recording?.confirm(steps);
        // A completed gesture cannot prove which panel opened or whether
        // Back only hid the keyboard. Ask chat for current screen evidence.
        const needsScreen = gesture || menu || (operation &&
          ['openListItem', 'swipeRow', 'openPicker', 'chooseOption', 'pickOption', 'recentApps'].includes(lastAction!)) ||
          (candidate.id.startsWith('omu.') && (lastAction === 'swipe' || lastAction === 'back'));
        return { steps: steps.length, ...('final' in result && { bluetooth: result.final }),
          ...(switched && candidate.skillArgs?.appName && { launch: { name: candidate.skillArgs.appName, app: switched } }),
          ...(home && { home }), ...(needsScreen && { needsScreen }) };
      } catch (error) {
        const code = reason(error);
        if (code !== 'ACTION_OUTCOME_UNKNOWN') signal.throwIfAborted();
        throw Error(code.length <= 80 ? code : 'SKILL_FAILED');
      }
    },
  };
}
