import { previewMediaType, readPreview } from '../../../dist/api/preview.js';
import { maxCopyBytes, maxPasteBytes, typingKeys, validTypingText } from '../../../dist/service/devices/live-preview.js';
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

  #textTarget(device, streamId, { width, height, frame }, host) {
    const reference = this.reference(device, streamId, width, height, frame);
    const stream = this.#current, channel = stream.clipboard;
    const check = () => {
      if (stream !== this.#current || stream.touch.signal.aborted) throw Error('STALE_OBSERVATION');
      if (!channel || channel !== stream.clipboard || !host.isFocused()) throw Error('CLIPBOARD_UNAVAILABLE');
    };
    check();
    return { stream, reference, check };
  }

  async keyboard(device, streamId, input, host) {
    const { stream, reference, check } = this.#textTarget(device, streamId, input, host);
    if (!stream.keyboard) throw Error('LIVE_CONTROL_UNAVAILABLE');
    const { action, text, key } = input;
    if (action === 'type') {
      if (!validTypingText(text)) throw Error('INVALID_INPUT_TEXT');
    } else if (action !== 'key' || !typingKeys.includes(key)) throw Error('INVALID_PARAMETER');
    const body = { ...reference, action, ...(action === 'type' ? { text } : { key }) };
    await stream.touch.enqueue(body, { checkText: check });
  }

  async clipboard(device, streamId, input, host) {
    const { action, recordSkill } = input;
    if (action !== 'copy' && action !== 'paste') throw Error('INVALID_PARAMETER');
    const { stream, reference, check } = this.#textTarget(device, streamId, input, host);
    const body = { ...reference, action };
    if (action === 'paste') {
      // Electron reads asynchronously. The click targeting the field can
      // fail, or the active device can change, before the text arrives.
      const priorFailure = stream.touch.failedGesture;
      let text;
      try { text = await host.readText(); }
      catch { throw Error('CLIPBOARD_UNAVAILABLE'); }
      check();
      if (stream.touch.failedGesture !== priorFailure) throw Error('STALE_OBSERVATION');
      if (typeof text !== 'string' || !text) throw Error('CLIPBOARD_EMPTY');
      if (Buffer.byteLength(text) > maxPasteBytes) throw Error('CLIPBOARD_TOO_LARGE');
      body.text = text;
    }
    const reply = await stream.touch.enqueue(body, { checkText: check });
    if (action === 'copy') {
      check();
      if (typeof reply?.text !== 'string' || !reply.text) throw Error('CLIPBOARD_EMPTY');
      if (Buffer.byteLength(reply.text) > maxCopyBytes) throw Error('CLIPBOARD_TOO_LARGE');
      try { await host.writeText(reply.text); }
      catch { throw Error('CLIPBOARD_UNAVAILABLE'); }
    } else if (recordSkill === true) {
      // The clipboard may already have changed. Record only the text sent
      // by this paste, after the phone accepted it on the same stream.
      check();
      return { text: body.text };
    }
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
        headers: { Accept: previewMediaType, ...(!images && { 'X-OMU-Touch': '1', 'X-OMU-Clipboard': '1' }) }, signal,
      });
      stream.previewId = response.headers.get('X-OMU-Preview');
      stream.keyboard = response.headers.get('X-OMU-Keyboard') === '1';
      // Heartbeats cover an unchanged video. An interrupted HTTP connection
      // still times out even when the peer never sends FIN.
      const capability = (nativeTouch, clipboard) => {
        stream.touch.enabled = nativeTouch;
        // A replacement control socket must never complete a previous copy.
        stream.clipboard = clipboard ? Symbol('clipboard') : undefined;
        send({ nativeTouch, ...(clipboard && { clipboard }), ...(clipboard && stream.keyboard && { keyboard: true }) });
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
