import { ApiError, requirePermission, type ApiData } from '../../storage/api-data.js';
import { compileScript } from '../../automation/runner.js';
import { readScriptEnvelope } from '../../automation/scripts/document.js';
import type { SkillCatalog } from '../../automation/workflows/catalog.js';
import { requireRunAccess } from '../access.js';
import { historyPage, newest, pageResult, paginate } from '../pagination.js';
import type { RunService } from '../../service/runs/service.js';
import type { Handler } from './types.js';

const allPlatforms = ['android', 'harmony', 'ios'] as const;

async function checkScript(document: unknown) {
  let script: ReturnType<typeof readScriptEnvelope>;
  try { script = readScriptEnvelope(document); }
  catch (error) { throw new ApiError(422, 'INVALID_SCRIPT', (error as Error).message); }
  const candidates = script.platform ? [script.platform] : allPlatforms;
  const results = await Promise.allSettled(candidates.map((platform) => compileScript(script, platform)));
  const supported = candidates.filter((_, index) => results[index].status === 'fulfilled');
  if (!supported.length) {
    const failure = results.find((result) => result.status === 'rejected');
    const errorCode = failure?.reason?.message;
    throw new ApiError(422, typeof errorCode === 'string' ? errorCode.split(':')[0] : 'INVALID_SCRIPT',
      typeof errorCode === 'string' ? errorCode : 'INVALID_SCRIPT');
  }
  return { document: script, supported };
}

export function scriptRoutes(data: ApiData, runs: RunService, skills: SkillCatalog): Record<string, Handler> {
  return {
    async listSkills({ parameters, send }) {
      send(200, paginate(await skills.list(), parameters, 'skills',
        item => item.id + '!' + String(2147483647 - item.version).padStart(10, '0'), true));
    },
    listScripts({ grant, parameters, send }) {
      const scope = 'scripts/' + Boolean(parameters.includeArchived);
      const items = data.listScripts(grant!, parameters.includeArchived === true, historyPage(parameters, scope));
      send(200, pageResult(items, parameters, scope, newest));
    },
    async createScript({ grant, body, send }) {
      const input = body as { title: string; source: string; script?: unknown; runId?: string; artifactId?: string;
        conversationId?: string; throughTurn?: number };
      let document = input.script;
      if (input.source === 'runRecording') {
        requirePermission(grant!, 'artifacts:read');
        requireRunAccess(data, runs, grant!, input.runId!);
        const artifact = await runs.getArtifact(input.runId!, input.artifactId!);
        if (artifact.kind !== 'recording') throw new ApiError(422, 'INVALID_RECORDING_ARTIFACT');
        document = JSON.parse(artifact.data.toString('utf8'));
      } else if (input.source === 'conversationRecording') {
        requirePermission(grant!, 'artifacts:read');
        document = data.conversationRecording(grant!, input.conversationId!, input.throughTurn);
      }
      const script = await checkScript(document);
      const result = data.createScript(grant!, input.title, script.document, script.supported);
      send(201, result.summary, { ETag: result.etag, Location: '/api/scripts/' + result.summary.id });
    },
    getScript({ grant, parameters, send }) {
      const result = data.getScript(grant!, String(parameters.scriptId));
      send(200, result.summary, { ETag: result.etag });
    },
    async updateScript({ grant, body, parameters, send }) {
      const change = body as { title?: string; archived?: boolean; script?: { steps: unknown[] } };
      const checked = change.script ? await checkScript(change.script) : undefined;
      const result = data.updateScript(grant!, String(parameters.scriptId), String(parameters['If-Match']),
        checked ? { ...change, script: checked.document } : change, checked?.supported);
      send(200, result.summary, { ETag: result.etag });
    },
    deleteScript({ grant, parameters, send }) {
      data.deleteScript(grant!, String(parameters.scriptId), String(parameters['If-Match']));
      send(204);
    },
    downloadScript({ grant, parameters, send }) {
      const result = data.getScriptContent(grant!, String(parameters.scriptId));
      send(200, result.document, { ETag: result.etag });
    },
  };
}
