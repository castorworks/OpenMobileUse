import { previewMediaType, readPreview } from '../../../dist/api/preview.js';
import { devicePath, errorCode } from './requests.mjs';
import { LiveTouch } from './live-touch.mjs';

// One selected device per window. Keep credentials and the HTTP connection
// in the main process. A renderer may have at most one unacknowledged frame.
export class LivePreview {
  #current;

  constructor(emit) {
    this.emit = emit;
  }

  stop(streamId) {
    const stream = this.#current;
    if (!stream || (streamId && stream.id !== streamId)) return;
    this.#current = undefined;
    stream.cancel.abort();
    return stream.done;
  }

  ack(streamId) {
    if (this.#current && this.#current.id === streamId) this.#current.ack?.();
  }

  touch(device, streamId, input) {
    const { width, height, frame } = input;
    const reference = this.reference(device, streamId, width, height, frame);
    return this.#current.touch.push(reference, input);
  }

  reference(device, streamId, width, height, frame) {
    const stream = this.#current;
    if (!stream || stream.id !== streamId || stream.device !== device || !stream.frame ||
        stream.cancel.signal.aborted) throw Error('STALE_OBSERVATION');
    if (!stream.previewId) throw Error('LIVE_CONTROL_UNAVAILABLE');
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384))
      throw Error('INVALID_PARAMETER');
    if (!Number.isSafeInteger(frame) || frame <= 0 || frame > stream.frame) throw Error('STALE_OBSERVATION');
    return { id: stream.previewId, frame, width, height };
  }

  start({ api, signal }, device, streamId, images) {
    if (typeof streamId !== 'string' || !/^[\w-]{1,128}$/.test(streamId) ||
        typeof device !== 'string' || !/^[\w-]{1,128}$/.test(device) || typeof images !== 'boolean')
      throw Error('INVALID_PARAMETER');
    this.stop();
    const stream = { id: streamId, device, frame: 0, cancel: new AbortController() };
    this.#current = stream;
    const active = AbortSignal.any([signal, stream.cancel.signal]);
    stream.touch = new LiveTouch(api, device, active, () => stream.cancel.abort());
    const send = value => {
      if (this.#current === stream && !signal.aborted)
        this.emit({ type: 'livePreview', device, streamId, ...value });
    };
    stream.done = this.#follow(stream, api, active, device, images, send).catch(error => {
      const code = errorCode(error);
      send({ error: code === 'NOT_FOUND' || error.status === 405 ? 'LIVE_PREVIEW_UNAVAILABLE' :
        error.status === 403 ? 'FORBIDDEN' : code });
    }).finally(() => {
      if (this.#current === stream) this.#current = undefined;
      stream.cancel.abort();
    });
  }

  async #follow(stream, api, signal, device, images, send) {
    const timeout = setTimeout(() => stream.cancel.abort(), 16_000);
    const startup = setTimeout(() => stream.cancel.abort(), 35_000);
    signal.addEventListener('abort', () => stream.ack?.(), { once: true });
    try {
      const response = await api.request(devicePath(device) + '/preview' + (images ? '?images=true' : ''), {
        headers: { Accept: previewMediaType, ...(!images && { 'X-OMU-Touch': '1' }) }, signal,
      });
      stream.previewId = response.headers.get('X-OMU-Preview');
      // Heartbeats cover an unchanged video. An interrupted HTTP connection
      // still times out even when the peer never sends FIN.
      const capability = nativeTouch => {
        stream.touch.enabled = nativeTouch;
        send({ nativeTouch });
      };
      for await (const frame of readPreview(response, () => timeout.refresh(), capability)) {
        signal.throwIfAborted();
        clearTimeout(startup);
        const ready = Promise.withResolvers();
        stream.ack = ready.resolve;
        stream.frame++;
        send(frame);
        await ready.promise;
        stream.ack = undefined;
        signal.throwIfAborted();
      }
      throw Error('LIVE_PREVIEW_INTERRUPTED');
    } finally {
      clearTimeout(timeout);
      clearTimeout(startup);
    }
  }
}
