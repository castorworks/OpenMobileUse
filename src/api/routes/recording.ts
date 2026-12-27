import { pipeline } from 'node:stream/promises';
import type { RunService } from '../../service/runs/service.js';
import type { RecordingOptions } from '../../service/recording/types.js';
import { ApiError, hasPermission, type ApiData, type Grant } from '../../storage/api-data.js';
import { authorizeRecording } from '../access.js';
import type { Handler, RouteContext } from './types.js';

export function recordingRoutes(data: ApiData, runs: RunService): Record<string, Handler> {
  const { recordings } = runs;
  function current(grant: Grant) {
    const live = data.currentGrant(grant);
    if (!live) throw new ApiError(401, 'UNAUTHORIZED');
    return live;
  }
  const owner = (grant: Grant) => hasPermission(grant, '*') ? undefined : grant.subject;
  function accessible({ grant, parameters }: RouteContext) {
    const live = current(grant!);
    const value = recordings.store.get(String(parameters.recordingId), owner(live));
    authorizeRecording(live, value.deviceId);
    return value;
  }

  return {
    startRecording({ grant, body, parameters, send }) {
      const input = body as RecordingOptions & { deviceId: string };
      const { value, created } = recordings.start(current(grant!), input.deviceId, input, 'api:' + parameters['Idempotency-Key']);
      send(created ? 202 : 200, value, { Location: '/api/recordings/' + value.id });
    },
    listRecordings({ grant, parameters, send }) {
      const live = current(grant!);
      const id = String(parameters.deviceId);
      authorizeRecording(live, id);
      runs.getDevice(id);
      send(200, { items: recordings.store.list(id, owner(live)) });
    },
    getRecording(context) {
      context.send(200, accessible(context));
    },
    async stopRecording(context) {
      const stopped = await recordings.stop(accessible(context));
      authorizeRecording(current(context.grant!), stopped.deviceId);
      context.send(200, stopped);
    },
    async downloadRecording(context) {
      const value = accessible(context);
      const part = context.parameters.part;
      const { file, sizeBytes, index } = await recordings.store.download(value, part === undefined ? undefined : Number(part));
      const { response, grant } = context;
      const verify = () => authorizeRecording(current(grant!), value.deviceId);
      const watch = setInterval(() => {
        try { verify(); } catch { response.destroy(); }
      }, 1000);
      try {
        verify();
        response.writeHead(200, {
          'Content-Type': 'video/mp4', 'Content-Length': sizeBytes,
          'Content-Disposition': 'attachment; filename="' + value.id + (index ? '.' + index : '') + '.mp4"',
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        });
        await pipeline(file.createReadStream(), response);
      } finally {
        clearInterval(watch);
        await file.close();
      }
    },
  };
}
