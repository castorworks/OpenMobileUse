import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError, hasPermission, historyAccess, type ApiData, type Grant } from '../../storage/api-data.js';
import type { RunRequest, RunService } from '../../service/runs/service.js';
import { authorizeRun, requireRunAccess } from '../access.js';
import { header } from '../contract.js';
import { historyPage, newest, pageResult } from '../pagination.js';
import type { RouteContext, Handler } from './types.js';

const terminal = new Set(['succeeded', 'failed', 'cancelled']);

function visibleRun(run: ReturnType<RunService['getRun']>, grant: Grant) {
  if (run.result && (!hasPermission(grant, 'artifacts:read') || !hasPermission(grant, 'devices:read') ||
      !hasPermission(grant, 'runs:submit'))) {
    delete run.result.screenRecording;
    delete run.result.screenRecordings;
  }
  // A receipt can contain a local image patch or the field's previous value.
  // Another token for the same subject might have fewer viewing permissions.
  if (run.result?.skillStep && (!hasPermission(grant, 'artifacts:read') || !hasPermission(grant, 'devices:read'))) {
    delete run.result.skillStep;
    delete run.result.skillLaunch;
    delete run.result.skillList;
  }
  return hasPermission(grant, 'artifacts:read') ? run : { ...run, artifacts: [] };
}

async function streamEvents(data: ApiData, runs: RunService, context: RouteContext, id: string, grant: Grant) {
  const { request, response, parameters } = context;
  let after = Number(parameters['Last-Event-ID'] ?? parameters.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new ApiError(400, 'INVALID_PARAMETER', 'Last-Event-ID');
  let batch = runs.events(id, after, 200);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  let lastHeartbeat = Date.now();
  try {
    while (!controller.signal.aborted) {
      if (!data.currentGrant(grant)) break;
      for (const event of batch.items) {
        after = event.sequence;
        if (event.type === 'artifact.available' && !hasPermission(grant, 'artifacts:read')) continue;
        if (!response.write('id: ' + event.sequence + '\nevent: ' + event.type +
          '\ndata: ' + JSON.stringify(event) + '\n\n')) await once(response, 'drain', { signal: controller.signal });
      }
      // A page can end in retired artifact events omitted by the store.
      if (batch.nextAfter === undefined) after = Math.max(after, batch.lastEventId);
      // The event cursor is authoritative. Do not read result payloads or
      // artifact metadata (or query empty batches) on every idle heartbeat.
      while (true) {
        const head = runs.runHead(id);
        if (head.lastEventId > after) break;
        if (terminal.has(head.status) || !data.currentGrant(grant)) return;
        if (Date.now() - lastHeartbeat >= 15000) {
          response.write(': keep-alive\n\n');
          lastHeartbeat = Date.now();
        }
        await sleep(250, undefined, { signal: controller.signal });
      }
      batch = runs.events(id, after, 200);
    }
  } catch (error) {
    if (!controller.signal.aborted) response.destroy(error as Error);
  } finally {
    response.end();
    request.resume();
  }
}

export function runRoutes(data: ApiData, runs: RunService, isDraining: () => boolean): Record<string, Handler> {
  return {
    async createRun({ grant, body, parameters, send }) {
      if (isDraining()) throw new ApiError(503, 'SERVICE_DRAINING');
      const request = body as RunRequest;
      authorizeRun(grant!, request);
      const summary = await runs.submit(request, grant!, String(parameters['Idempotency-Key']));
      send(terminal.has(summary.status) ? 200 : 202, summary, { Location: '/api/runs/' + summary.id });
    },
    listRuns({ grant, parameters, send }) {
      const scope = 'runs/' + (parameters.deviceId ?? '') + '/' + (parameters.status ?? '') +
        (parameters.view || parameters.activeOnly ? '/' + (parameters.view ?? '') + '/' + !!parameters.activeOnly : '');
      const items = runs.listRuns({
        ...historyAccess(grant!), ...historyPage(parameters, scope),
        deviceId: parameters.deviceId as string | undefined,
        status: parameters.status as string | undefined,
        view: parameters.view as 'workbench' | undefined,
        activeOnly: parameters.activeOnly === true,
      });
      send(200, pageResult(items, parameters, scope, newest));
    },
    getRun({ grant, parameters, send }) {
      const id = String(parameters.runId);
      requireRunAccess(data, runs, grant!, id);
      const run = runs.getRun(id);
      send(200, visibleRun(run, grant!));
    },
    async cancelRun({ grant, parameters, send }) {
      const id = String(parameters.runId);
      requireRunAccess(data, runs, grant!, id);
      // A timeout may commit its follow-up while the stop request is in flight.
      let current = runs.getRun(id);
      for (let count = 0; count < 2 && typeof current.result?.continuedBy === 'string'; count++) {
        const child = current.result.continuedBy;
        requireRunAccess(data, runs, grant!, child);
        current = runs.getRun(child);
      }
      const run = await runs.cancelRun(current.id);
      send(terminal.has(run.status) ? 200 : 202, visibleRun(run, grant!));
    },
    async getRunEvents(context) {
      const { grant, parameters, send, request } = context;
      const id = String(parameters.runId);
      requireRunAccess(data, runs, grant!, id);
      if (header(request, 'accept')?.includes('text/event-stream')) {
        await streamEvents(data, runs, context, id, grant!);
        return;
      }
      const after = Number(parameters.after ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new ApiError(400, 'INVALID_PARAMETER', 'after');
      const page = runs.events(id, after, Number(parameters.limit ?? 50));
      send(200, hasPermission(grant!, 'artifacts:read') ? page : {
        ...page, items: page.items.filter((event) => event.type !== 'artifact.available'),
      });
    },
    async downloadArtifact({ grant, parameters, send }) {
      const runId = String(parameters.runId);
      requireRunAccess(data, runs, grant!, runId);
      const result = await runs.getArtifact(runId, String(parameters.artifactId));
      send(200, result.data, { 'Content-Type': result.mediaType });
    },
  };
}
