import { ApiError, canUseDevice, hasPermission, requireDevice, requirePermission, type Grant, type ApiData } from '../storage/api-data.js';
import type { RunService, RunRequest } from '../service/runs/service.js';

export function authorizeRun(grant: Grant, request: RunRequest) {
  requirePermission(grant, 'runs:submit');
  requireDevice(grant, request.deviceId);
  const input = request.input as Record<string, unknown>;
  if (input.livePreview !== undefined || input.recordSkill === true) {
    for (const scope of ['devices:read', 'runs:read', 'artifacts:read']) requirePermission(grant, scope);
  }
  if (request.kind === 'diagnose' || input.includeLayout === true) requirePermission(grant, 'devices:diagnose');
  if (request.kind === 'capture' && input.reconcilePendingActions === true) requirePermission(grant, 'devices:reconcile');
  if (request.kind === 'chat' || input.conversationId) requirePermission(grant, 'conversations:write');
  if (typeof input.scriptId === 'string' || typeof input.skillId === 'string') requirePermission(grant, 'scripts:read');
}

export function requireRunAccess(data: ApiData, runs: RunService, grant: Grant, id: string) {
  const owner = runs.getRunOwner(id);
  if (owner === undefined || (owner !== grant.subject && !hasPermission(grant, '*')))
    throw new ApiError(404, 'RUN_NOT_FOUND');
  const run = runs.runHead(id);
  if (!canUseDevice(grant, run.deviceId)) throw new ApiError(404, 'RUN_NOT_FOUND');
  // Observe the current permissions for SSE sessions and token revocation.
  if (!data.currentGrant(grant)) throw new ApiError(401, 'UNAUTHORIZED');
  return run;
}
