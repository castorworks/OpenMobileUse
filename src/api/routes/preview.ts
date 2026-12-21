import { once } from 'node:events';
import type { RunService } from '../../service/runs/service.js';
import type { ClipboardInput, TouchInput } from '../../service/devices/live-controls.js';
import { ApiError, hasPermission, requireDevice, requirePermission, type ApiData, type Grant } from '../../storage/api-data.js';
import { previewHeader, previewMediaType, touchHeader } from '../preview.js';
import type { Handler } from './types.js';

type Viewer = { id: string; cancel: AbortController; done: Promise<void> };

function authorize(grant: Grant | undefined, id: string) {
  if (!grant) throw new ApiError(401, 'UNAUTHORIZED');
  for (const scope of ['devices:read', 'runs:submit', 'runs:read', 'artifacts:read'])
    requirePermission(grant, scope);
  requireDevice(grant, id);
  return hasPermission(grant, '*') ? undefined : grant.subject;
}

// A read-only viewer does not enqueue a run, own the device lock, or keep
// an otherwise idle managed service from restarting for an upgrade.
export class DevicePreviews {
  private readonly viewers = new Set<Viewer>();
  private closed = false;

  constructor(private readonly data: ApiData, private readonly runs: RunService) {}

  get size() { return this.viewers.size; }

  async close() {
    this.closed = true;
    for (const viewer of this.viewers) viewer.cancel.abort();
    await Promise.allSettled(Array.from(this.viewers, viewer => viewer.done));
  }

  touch: Handler = async ({ grant, parameters, body, send }) => {
    const id = String(parameters.deviceId);
    grant = this.data.currentGrant(grant!);
    authorize(grant, id);
    requirePermission(grant!, 'devices:control');
    const input = body as TouchInput;
    input.recordSkill = input.phase === 'down' && !input.conversationId && parameters['X-OMU-Record-Skill'] === '1';
    if (input.conversationId) {
      requirePermission(grant!, 'conversations:write');
      const chat = this.data.getConversation(grant!, input.conversationId);
      if (chat.summary.deviceId !== id) throw new ApiError(409, 'CONVERSATION_DEVICE_MISMATCH');
      if (chat.summary.activeRunId) throw new ApiError(409, 'CONVERSATION_BUSY');
      if (input.conversationETag && chat.etag !== input.conversationETag) throw new ApiError(412, 'PRECONDITION_FAILED');
      input.conversationETag = chat.etag;
    }
    const recording = await this.runs.touch(id, grant!, input);
    if (!recording) return send(200, {});
    if (!('conversationId' in recording)) return send(200, recording);
    const { conversationId, conversationETag, step } = recording;
    if (!step) return send(200, { recordingError: 'TOUCH_RECORDING_UNAVAILABLE' });
    // Record a completed manual gesture only once, after UP. Never submit a
    // step run to "record" it, since that would operate the phone twice.
    try {
      const current = this.data.currentGrant(grant!);
      authorize(current, id);
      requirePermission(current!, 'devices:control');
      const revision = this.data.recordTouch(current!, this.runs.getDevice(id), conversationId, conversationETag, step);
      send(200, { recorded: true, chatId: conversationId, revision });
    } catch (error) {
      send(200, { recordingError: error instanceof ApiError ? error.code : 'TOUCH_RECORDING_UNAVAILABLE' });
    }
  };

  clipboard: Handler = async ({ grant, parameters, body, send }) => {
    const id = String(parameters.deviceId);
    const check = () => {
      const current = this.data.currentGrant(grant!);
      authorize(current, id);
      requirePermission(current!, 'devices:control');
      requirePermission(current!, 'devices:clipboard');
      return current!;
    };
    const text = await this.runs.clipboard(id, check(), body as ClipboardInput);
    // The grant may have been revoked while waiting for the device reply.
    check();
    send(200, text === undefined ? {} : { text });
  };

  stream: Handler = async ({ grant, response, parameters }) => {
    if (this.closed) throw new ApiError(503, 'SERVICE_DRAINING');
    const id = String(parameters.deviceId);
    const owner = authorize(grant, id);
    const existing = Array.from(this.viewers).filter(viewer => viewer.id === id && !viewer.cancel.signal.aborted);
    if (existing.length >= 4) throw new ApiError(429, 'PREVIEW_LIMIT');
    const cancel = new AbortController();
    const { signal } = cancel;
    // Some phones only support one hardware encoder. A second viewer can
    // subscribe without replacing or interrupting the first viewer's stream.
    if (response.destroyed) return;
    response.once('close', () => cancel.abort());
    const optedIn = parameters['X-OMU-Touch'] === '1' && hasPermission(grant!, 'devices:control');
    const clipboard = parameters['X-OMU-Clipboard'] === '1' && hasPermission(grant!, 'devices:clipboard');
    const notify = (ready: boolean, canCopy: boolean) => {
      if (!signal.aborted && !response.destroyed) response.write(touchHeader(ready, clipboard && canCopy));
    };
    const source = this.runs.previewSource(id, signal, parameters.images === true || existing.length > 0, grant!,
      optedIn ? notify : undefined);
    source.checkAccess(owner);
    const check = () => {
      const current = this.data.currentGrant(grant!);
      source.checkAccess(authorize(current, id));
      if (optedIn) requirePermission(current!, 'devices:control');
    };
    signal.addEventListener('abort', () => {
      if (response.writableNeedDrain) response.destroy();
    }, { once: true });
    response.writeHead(200, {
      'X-OMU-Preview': source.control.id,
      ...(optedIn && clipboard && { 'X-OMU-Keyboard': '1' }),
      'Content-Type': previewMediaType, 'Cache-Control': 'no-store, no-transform',
      'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    let lastWrite = Date.now();
    const heartbeat = setInterval(() => {
      try {
        check();
        if (Date.now() - lastWrite >= 5000 && response.writableNeedDrain) cancel.abort();
        if (Date.now() - lastWrite >= 4000 && !response.writableNeedDrain) {
          response.write(previewHeader());
          lastWrite = Date.now();
        }
      } catch { cancel.abort(); }
    }, 1000);
    const send = async () => {
      try {
        for await (const frame of source.frames) {
          signal.throwIfAborted();
          if (source.verifyNetwork && (frame.format !== 'h264' || frame.keyFrame)) {
            await source.verifyNetwork(!grant!.devices.includes('*'));
            signal.throwIfAborted();
          }
          check();
          const header = previewHeader(frame);
          source.control.sent(frame.format);
          response.write(header);
          lastWrite = Date.now();
          if (!response.write(frame.data)) {
            // Don't queue frames for a stalled client, or skip H.264 deltas.
            await once(response, 'drain', { signal });
          }
        }
      } catch {
        // Never forward driver details or a partial JSON error into the stream.
      } finally {
        clearInterval(heartbeat);
        cancel.abort();
        response.end();
      }
    };
    const viewer = { id, cancel, done: send() };
    this.viewers.add(viewer);
    try { await viewer.done; }
    finally { this.viewers.delete(viewer); }
  };
}
