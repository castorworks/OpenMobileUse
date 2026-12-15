import { requireDevice, type ApiData } from '../../storage/api-data.js';
import { historyPage, newest, pageResult, sequenceCursor } from '../pagination.js';
import type { RunService } from '../../service/runs/service.js';
import type { Handler } from './types.js';

export function conversationRoutes(data: ApiData, runs: RunService): Record<string, Handler> {
  return {
    listConversations({ grant, parameters, send }) {
      const deviceId = parameters.deviceId === undefined ? undefined : String(parameters.deviceId);
      const scope = 'conversations/' + (deviceId ?? '');
      const items = data.listConversations(grant!, deviceId, historyPage(parameters, scope));
      send(200, pageResult(items, parameters, scope, newest));
    },
    createConversation({ grant, body, send }) {
      const input = body as { deviceId: string; title?: string; sourceScriptId?: string; sourceScriptETag?: string };
      requireDevice(grant!, input.deviceId);
      const device = runs.getDevice(input.deviceId);
      const result = input.sourceScriptId
        ? data.continueRecording(grant!, device, input.sourceScriptId, input.sourceScriptETag!, input.title)
        : data.createConversation(grant!, device, input.title);
      send(201, result.summary, { ETag: result.etag, Location: '/api/conversations/' + result.summary.id });
    },
    getConversation({ grant, parameters, send }) {
      const result = data.getConversation(grant!, String(parameters.conversationId));
      send(200, result.summary, { ETag: result.etag });
    },
    renameConversation({ grant, body, parameters, send }) {
      const result = data.renameConversation(grant!, String(parameters.conversationId), String(parameters['If-Match']),
        (body as { title: string }).title);
      send(200, result.summary, { ETag: result.etag });
    },
    deleteConversation({ grant, parameters, send }) {
      data.deleteConversation(grant!, String(parameters.conversationId), String(parameters['If-Match']));
      send(204);
    },
    listMessages({ grant, parameters, send }) {
      const id = String(parameters.conversationId);
      const scope = 'messages/' + id;
      const items = data.listMessages(grant!, id, sequenceCursor(parameters, scope), Number(parameters.limit ?? 50) + 1);
      send(200, pageResult(items, parameters, scope, item => String(item.sequence).padStart(16, '0')));
    },
    listTurns({ grant, parameters, send }) {
      const id = String(parameters.conversationId);
      const scope = 'turns/' + id;
      const items = data.listTurns(grant!, id, sequenceCursor(parameters, scope) ?? Number.MAX_SAFE_INTEGER,
        Number(parameters.limit ?? 50) + 1);
      send(200, pageResult(items, parameters, scope, item => String(item.turn)));
    },
    downloadConversationRecording({ grant, parameters, send }) {
      send(200, data.conversationRecording(grant!, String(parameters.conversationId), parameters.throughTurn as number | undefined));
    },
  };
}
