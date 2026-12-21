import { ApiError, canUseDevice, hasPermission, requireDevice, requirePermission, type Grant } from '../../storage/api-data.js';
import { byId, paginate } from '../pagination.js';
import type { RunService } from '../../service/runs/service.js';
import type { Handler } from './types.js';

export function deviceRoutes(runs: RunService): Record<string, Handler> {
  const settings = (grant: Grant) => ({
    ...runs.antiIdle.settings(id => canUseDevice(grant, id)),
    canEdit: hasPermission(grant, 'devices:control'),
    canEditGlobal: hasPermission(grant, 'devices:control') && grant.devices.includes('*'),
  });
  return {
    getAntiIdle: ({ grant, send }) => send(200, settings(grant!)),
    setAntiIdle({ grant, body, send }) {
      requirePermission(grant!, 'devices:read');
      const { deviceId, mode } = body as { deviceId?: string; mode: 'inherit' | 'on' | 'off' };
      if (deviceId) requireDevice(grant!, deviceId);
      else if (!grant!.devices.includes('*')) throw new ApiError(403, 'FORBIDDEN');
      runs.antiIdle.set(mode, deviceId);
      send(200, settings(grant!));
    },
    async listDevices({ grant, parameters, send }) {
      const monitor = parameters.monitor === true;
      const items = (await runs.listDevices(parameters.refresh === true, monitor && !parameters.cursor))
        .filter((item) => canUseDevice(grant!, item.id));
      const page = paginate(items, parameters, 'devices', byId, true);
      if (monitor && hasPermission(grant!, 'devices:control')) {
        await Promise.all(page.items.map(async item => {
          if (item.state !== 'available' || item.busy) return;
          const screenState = await runs.screenState(item.id);
          if (screenState) Object.assign(item, { screenState });
        }));
      }
      send(200, page);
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
