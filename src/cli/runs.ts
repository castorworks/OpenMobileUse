import { randomUUID } from 'node:crypto';
import { ApiError, isTransientApiError, terminalRunStatus, type ApiClient, type RunEvent, type RunRequest } from '../api/client.js';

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
      if (isTransientApiError(error)) return submit();
      throw error;
    });
    runId = accepted.id;
    if (interrupted && !terminalRunStatus(accepted.status)) cancel();
    const runIds = [runId];
    const run = await api.waitRun(runId, {
      followContinuations: request.kind === 'chat',
      onRun(current) {
        if (current.id !== runId) {
          runId = current.id;
          runIds.push(runId);
        }
      },
    });
    await cancellation;
    return { run, cancelError, runIds };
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
