import { reason } from '../../execution/observation.js';
import type { PortableStep } from '../../automation/runner.js';
import type { ArtifactStore } from '../../storage/artifact-store.js';
import type { Artifact, RunData, RunRow, RunResult as Result, RunStore } from '../../storage/run-store.js';
import type { DeviceRegistry } from '../devices/registry.js';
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

// Confirmed steps and the conversation must commit together. The recording
// file is staged first and published only with the winning terminal status.
export class RunResults {
  constructor(
    private readonly data: RunData,
    private readonly store: RunStore,
    private readonly resources: RunResources,
    private readonly artifacts: ArtifactStore,
    private readonly devices: DeviceRegistry,
  ) {}

  event(id: string, type: 'run.progress' | 'step.result', body: Record<string, unknown>) {
    this.data.transaction(() => this.store.event(id, type, body));
  }

  roundSteps(id: string, steps: Record<string, unknown>[] = []) {
    this.data.transaction(() => {
      for (const step of steps) this.store.event(id, 'step.result', step);
    });
  }

  confirm(row: RunRow, job: Job, step: PortableStep) {
    this.confirmSteps(row, job, [step]);
  }

  // A verified workflow must be replayable in full, including any paired
  // navigation markers. Never publish a prefix if recording fails midway.
  confirmSteps(row: RunRow, job: Job, steps: readonly PortableStep[]) {
    try {
      this.data.transaction(() => {
        const insert = this.data.db.prepare(`
          INSERT INTO service_confirmed_steps (runId,sequence,body)
          SELECT ?,COALESCE(MAX(sequence),0)+1,? FROM service_confirmed_steps WHERE runId = ?
        `);
        for (const step of steps) {
          insert.run(row.id, JSON.stringify(step), row.id);
          if (job.conversation) {
            this.resources.recordConversationStep?.({
              id: job.conversation.id, turn: job.conversation.turn, runId: row.id, step,
            });
          }
        }
      });
    } catch {
      throw Error('RECORDING_WRITE_FAILED');
    }
  }

  async publishAndFinish(row: RunRow, result: Result) {
    const steps = this.data.db.prepare('SELECT body FROM service_confirmed_steps WHERE runId = ? ORDER BY sequence')
      .all(row.id).map((item) => json<PortableStep>(String(item.body)));
    const hasRecording = this.data.db.prepare(`
      SELECT 1 FROM service_artifacts WHERE runId = ? AND json_extract(metadata,'$.kind') = 'recording'
    `).get(row.id);
    let recording: Artifact | undefined;
    if (steps.length && !hasRecording) {
      try {
        const platform = this.devices.deviceRow(row.deviceId).platform;
        recording = await this.artifacts.write(row.id, 'recording', 'application/json',
          JSON.stringify({ platform, steps }) + '\n');
      } catch {
        if (result.reason !== 'ACTION_OUTCOME_UNKNOWN')
          result = { ...result, status: 'failed', reason: 'RECORDING_WRITE_FAILED' };
      }
    }
    try {
      const published = this.data.transaction(() => this.finishInTransaction(row, result, recording));
      if (!published && recording) await this.artifacts.discard(recording.id);
    } catch (error) {
      if (recording) await this.artifacts.discard(recording.id);
      throw error;
    }
  }

  finish(row: RunRow, result: Result) {
    this.data.transaction(() => this.finishInTransaction(row, result));
  }

  finishInTransaction(row: RunRow, outcome: Result, recording?: Artifact) {
    return this.store.finishInTransaction(row.id, outcome, result => {
      if (recording) this.artifacts.publish(row.id, { ...recording, partial: result.status !== 'succeeded' });
      const conversation = json<Job>(row.job).conversation;
      if (conversation) {
        const answer = result.result?.answer;
        const sequence = this.resources.completeConversation?.({
          id: conversation.id, turn: conversation.turn, runId: row.id, status: result.status,
          answer: typeof answer === 'string' ? answer : undefined,
          reason: result.reason,
          replyRequested: result.result?.replyRequested === true,
        });
        if (sequence !== undefined)
          this.store.event(row.id, 'message.completed', { conversationId: conversation.id, sequence });
      }
    });
  }

  // Queued jobs are still safe to claim. Anything that had a live session
  // must finish without re-dispatching an action on restart.
  async recover(hasPending: (deviceId: string, runId: string) => boolean) {
    const unknown = this.data.db.prepare("SELECT * FROM service_runs WHERE status IN ('starting','running','cancelling')").all();
    for (const raw of unknown) {
      const row = raw as unknown as RunRow;
      const unconfirmed = hasPending(row.deviceId, row.id);
      await this.publishAndFinish(row, {
        status: 'failed', reason: unconfirmed ? 'ACTION_OUTCOME_UNKNOWN' : 'RUN_INTERRUPTED',
      });
    }
  }
}
