import { randomUUID } from 'node:crypto';
import { mergeTokenUsage, readTokenUsage } from '../shared/usage.js';
import { ApiError, isTransientApiError, terminalRunStatus, type ApiClient, type Run, type RunEvent, type RunRequest } from '../api/client.js';

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function segment(run: Run) {
  return {
    runId: run.id, status: run.status, reason: run.reason, startedAt: run.startedAt, finishedAt: run.finishedAt,
    modelCalls: count(run.result?.modelCalls), confirmedStepCount: count(run.result?.confirmedStepCount),
    modelUsage: run.result?.modelUsage, tokenUsage: readTokenUsage(run.result?.tokenUsage),
  };
}

function summarize(segments: ReturnType<typeof segment>[]) {
  if (segments.length < 2) return;
  const total = (key: 'modelCalls' | 'confirmedStepCount') => {
    let sum = 0;
    for (const part of segments) {
      const n = part[key];
      // A legacy or interrupted run may lack metrics. Never report a partial
      // count as the total or mistake an unknown step count for zero.
      if (n === undefined) return;
      sum += n;
    }
    return sum;
  };
  const usage = segments.map(s => s.modelUsage as Record<string, unknown> | undefined);
  const fields = ['intent', 'planning', 'perception', 'review', 'retries'];
  const modelUsage = usage.every(item => fields.every(field => count(item?.[field]) !== undefined))
    ? Object.fromEntries(fields.map(field => [field, usage.reduce((sum, item) => sum + Number(item?.[field]), 0)])) : undefined;
  return { segments, startedAt: segments[0].startedAt, modelCalls: total('modelCalls'), modelUsage,
    tokenUsage: mergeTokenUsage(segments.map(segment => segment.tokenUsage)),
    confirmedStepCount: total('confirmedStepCount') };
}

export function agentMetrics(rounds: unknown[]) {
  const values = rounds.map(round => round as Record<string, unknown> | undefined);
  const calls = values.map(round => count(round?.modelCalls));
  return {
    ...(calls.length && calls.every(n => n !== undefined) && { modelCalls: calls.reduce((sum, n) => sum + n, 0) }),
    tokenUsage: mergeTokenUsage(values.map(round => readTokenUsage(round?.tokenUsage))),
  };
}

export async function runAndWait(api: ApiClient, request: RunRequest) {
  let runId: string | undefined;
  let interrupted = false;
  let cancelError: string | undefined;
  let cancellation: Promise<void> | undefined;
  const cancel = () => {
    interrupted = true;
    const id = runId;
    if (id && !cancellation) {
      const requestCancel = () => api.cancelRun(id);
      cancellation = requestCancel().catch((error) => {
        if (isTransientApiError(error)) return requestCancel();
        throw error;
      }).then(() => {}, (error) => {
        cancelError = error instanceof ApiError ? error.code : 'CANCEL_REQUEST_FAILED';
      });
    }
  };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const idempotencyKey = randomUUID();
    const submit = () => api.submitRun(request, { idempotencyKey });
    const accepted = await submit().catch((error) => {
      if (request.kind === 'replay' && isTransientApiError(error))
        throw new ApiError('REPLAY_SUBMISSION_UNCONFIRMED', error.status);
      if (isTransientApiError(error)) return submit();
      throw error;
    });
    runId = accepted.id;
    if (interrupted && !terminalRunStatus(accepted.status)) cancel();
    const runIds = [runId];
    const segments: ReturnType<typeof segment>[] = [];
    const run = await api.waitRun(runId, {
      followContinuations: request.kind === 'chat',
      onRun(current) {
        if (current.kind === 'chat' && terminalRunStatus(current.status)) segments.push(segment(current));
        if (current.id !== runId) {
          runId = current.id;
          runIds.push(runId);
        }
      },
    });
    await cancellation;
    return { run, cancelError, runIds, chain: summarize(segments) };
  } catch (error) {
    if (runId && error instanceof ApiError) Object.assign(error, { runId });
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

export async function progressEvents(api: ApiClient, runId: string) {
  const events: { name: unknown; status: unknown }[] = [];
  let after = 0;
  do {
    const page: { items: RunEvent[]; nextAfter?: number } =
      await api.json('/api/runs/' + encodeURIComponent(runId) + '/events?limit=200&after=' + after);
    for (const event of page.items) {
      if (event.type === 'run.progress') events.push({ name: event.data.name, status: event.data.status });
    }
    if (!page.nextAfter || page.nextAfter <= after) return events;
    after = page.nextAfter;
  } while (true);
}
