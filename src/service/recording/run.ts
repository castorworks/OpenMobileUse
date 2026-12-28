import { reason } from '../../execution/observation.js';
import type { RunResult, RunRow } from '../../storage/run-store.js';
import type { Job, RunRequest, ServicePrincipal } from '../runs/contracts.js';
import type { ExecutionResult } from '../runs/execution.js';
import { directRecording, recordingAnswer } from './commands.js';
import type { ScreenRecordings } from './recordings.js';

// The model controls navigation only. Recording is an explicit, single
// postcondition of a successful run, outside retries and repeated rounds.
export async function executeWithRecording(recordings: ScreenRecordings, row: RunRow, request: RunRequest,
  job: Job, principal: ServicePrincipal, signal: AbortSignal, navigation: ExecutionResult): Promise<ExecutionResult> {
  const command = job.recordingCommand;
  const options = request.kind === 'chat' || request.kind === 'agent' ? request.input.screenRecording : undefined;
  if (command?.action === 'assess') return navigation.status === 'succeeded'
    ? { ...navigation, status: 'failed', reason: 'RECORDING_INTENT_UNVERIFIED' } : navigation;
  if (!command && !options) return navigation;
  const chinese = /\p{Script=Han}/u.test(String(request.input.message));
  const outcome: RunResult = directRecording(command) ? {
    status: 'succeeded',
    result: { kind: 'chat', conversationId: job.conversation?.id, turn: job.conversation?.turn,
      modelCalls: 0, confirmedStepCount: 0, replyRequested: false },
  } : navigation;
  if (outcome.status !== 'succeeded' || !outcome.result) return outcome;
  signal.throwIfAborted();
  const result = outcome.result;
  try {
    if (options) {
      const value = await recordings.startForRun(principal, row.deviceId, options, row.id, signal,
        command?.action === 'start' ? command.route : undefined);
      result.screenRecording = value;
      if (request.kind === 'chat') result.answer = [result.answer, recordingAnswer(value, chinese)].filter(Boolean).join('\n');
      if (!value.startedAt || value.status === 'failed' || value.status === 'stopping')
        return { ...outcome, status: 'failed', reason: value.reason ?? 'RECORDING_NOT_READY' };
      return outcome;
    }
    const items = recordings.store.list(row.deviceId, principal.subject);
    if (command?.action === 'list') {
      result.screenRecordings = items;
      result.answer = items.map(item => recordingAnswer(item, chinese)).join('\n') ||
        (chinese ? '没有录屏记录。' : 'No screen recordings.');
    } else {
      const latest = items[0];
      if (command?.action === 'stop' && (!latest || ['completed', 'failed'].includes(latest.status)))
        throw Error('RECORDING_NOT_ACTIVE');
      const value = command?.action === 'stop' ? await recordings.stop(latest) : latest;
      result.screenRecording = value;
      result.answer = value ? recordingAnswer(value, chinese) : (chinese ? '没有录屏记录。' : 'No screen recordings.');
      if (command?.action === 'stop' && value.status !== 'completed')
        return { ...outcome, status: 'failed', reason: value.reason ?? 'RECORDING_NOT_READY' };
    }
    return outcome;
  } catch (error) {
    signal.throwIfAborted();
    const code = reason(error);
    if (request.kind === 'chat') result.answer = [result.answer, (chinese ? '录屏请求失败，原因 ' : 'Recording request failed, ') + code]
      .filter(Boolean).join('\n');
    return { ...outcome, status: 'failed', reason: code };
  }
}
