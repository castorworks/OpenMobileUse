import type { Decide } from '../ai/loop/protocol.js';
import type { LocatorOptions } from '../ai/tools/locate.js';
import { runAgent } from '../ai/agent/agent.js';
import type { Device } from '../features/bluetooth/navigation.js';
import { ActionExecutor } from '../execution/executor.js';
import type { StepDevice } from '../execution/step-model.js';
import { runTask, type Task } from './tasks/task.js';

export type Progress = (event: {
  kind: 'action' | 'step' | 'evidence';
  name: string;
  status?: string;
  phase?: string;
  bluetooth?: boolean;
}) => void;

export async function executeRound(
  device: StepDevice & Device,
  identity: string,
  plan: {
    task?: Task;
    decide?: Decide;
    vision?: boolean;
    locatorOptions?: LocatorOptions;
  },
  signal: AbortSignal,
  progress: Progress = () => {},
) {
  signal.throwIfAborted();
  if (plan.decide && plan.task)
    return runTask(device, identity, plan.task, plan.decide, !!plan.vision, signal, progress, plan.locatorOptions);
  if (plan.decide)
    return runAgent(ActionExecutor.settings(device, signal), plan.decide, undefined, signal, progress);
  throw new Error('MISSING_TASK');
}
