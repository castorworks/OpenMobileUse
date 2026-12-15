import { canUseDevice, requireDevice } from '../../storage/api-data.js';
import { byId, paginate } from '../pagination.js';
import type { RunService } from '../../service/runs/service.js';
import type { Handler } from './types.js';

export function deviceRoutes(runs: RunService): Record<string, Handler> {
  return {
    async listDevices({ grant, parameters, send }) {
      const items = (await runs.listDevices(parameters.refresh === true)).filter((item) => canUseDevice(grant!, item.id));
      send(200, paginate(items, parameters, 'devices', byId, true));
    },
    getDevice({ grant, parameters, send }) {
      const id = String(parameters.deviceId);
      requireDevice(grant!, id);
      send(200, runs.getDevice(id));
    },
    listPendingActions({ grant, parameters, send }) {
      const id = String(parameters.deviceId);
      requireDevice(grant!, id);
      send(200, paginate(runs.listPendingActions(id), parameters, 'pending/' + id, byId, true));
    },
    async acknowledgeAction({ grant, body, parameters, send }) {
      const id = String(parameters.deviceId);
      requireDevice(grant!, id);
      send(200, await runs.acknowledgeAction(id, String(parameters.actionId),
        body as Parameters<RunService['acknowledgeAction']>[2], grant!));
    },
    listTasks: ({ parameters, send }) => send(200, paginate(runs.listTasks(), parameters, 'tasks', byId, true)),
    getTask: ({ parameters, send }) => send(200, runs.getTask(String(parameters.taskId))),
  };
}
