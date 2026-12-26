import { reason } from '../../execution/observation.js';
import type { DemonstrationStep } from '../../automation/recording/step.js';
import { kinds, type RunData, type RunRow, type RunResult as Result, type RunStore } from '../../storage/run-store.js';
import { json, type Job, type RunResources } from './contracts.js';

export function failed(signal: AbortSignal, code = 'DEVICE_ERROR'): Result {
  if (code === 'ACTION_OUTCOME_UNKNOWN') return { status: 'failed', reason: code };
  if (signal.aborted) {
    const abortCode = reason(signal.reason);
    if (abortCode === 'CANCELLED') return { status: 'cancelled', reason: abortCode };
    return { status: 'failed', reason: abortCode };
  }
  return { status: 'failed', reason: code };
}

export class RunResults {
  constructor(
    private readonly data: RunData,
    private readonly store: RunStore,
    private readonly resources: RunResources,
  ) {}

  event(id: string, type: 'run.progress' | 'step.result', body: Record<string, unknown>) {
    this.data.transaction(() => this.store.event(id, type, body));
  }

  confirm(row: RunRow, job: Job, step: DemonstrationStep) {
    const conversation = job.conversation;
    if (!conversation) return;
    try {
      this.data.transaction(() => this.resources.recordConversationStep?.({
        id: conversation.id, turn: conversation.turn, runId: row.id, step,
      }));
    } catch {
      throw Error('RECORDING_WRITE_FAILED');
    }
  }

  finish(row: RunRow, result: Result, after?: () => void) {
    this.data.transaction(() => {
      if (this.finishInTransaction(row, result) && result.result?.autoContinuable) after?.();
    });
  }

  finishInTransaction(row: RunRow, outcome: Result) {
    return this.store.finishInTransaction(row.id, outcome, result => {
      const conversation = json<Job>(row.job).conversation;
      if (conversation) {
        const answer = result.result?.answer;
        const guide = result.result?.guideRef as { id: string; version: number; name: string } | undefined;
        const sequence = this.resources.completeConversation?.({
          id: conversation.id, turn: conversation.turn, runId: row.id, status: result.status,
          answer: typeof answer === 'string' ? answer : undefined,
          guideRef: guide && { id: guide.id, version: guide.version, name: guide.name },
          reason: result.reason,
          replyRequested: result.result?.replyRequested === true,
        });
        if (sequence !== undefined)
          this.store.event(row.id, 'message.completed', { conversationId: conversation.id, sequence });
      }
    });
  }

  // Only currently supported queued jobs may be claimed. Fail retired jobs
  // and any interrupted session without re-dispatching a phone action.
  async recover(hasPending: (deviceId: string, runId: string) => boolean) {
    // A non-queued submission can still be between acceptance and claim at
    // shutdown. Only an explicit start window authorizes deferred execution.
    const unknown = this.data.db.prepare(`SELECT * FROM service_runs WHERE status IN ('running','cancelling')
      OR (status = 'queued' AND (kind NOT IN (${kinds.map(() => '?').join(',')})
        OR kind='replay' OR (kind NOT IN ('capture','diagnose') AND queueUntil IS NULL)
        OR (kind='capture' AND queueUntil IS NULL AND json_extract(request,'$.input.reconcilePendingActions')=1)))`).all(...kinds);
    for (const raw of unknown) {
      const row = raw as unknown as RunRow;
      const unconfirmed = hasPending(row.deviceId, row.id);
      this.finish(row, {
        status: 'failed', reason: unconfirmed ? 'ACTION_OUTCOME_UNKNOWN' :
          kinds.includes(row.kind) ? 'RUN_INTERRUPTED' : 'UNSUPPORTED_COMMAND',
      });
    }
  }
}
