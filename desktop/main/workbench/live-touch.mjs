import { devicePath, errorCode } from './requests.mjs';

// Keep the frame reader independent of the input connection. A slow HTTP
// write only replaces intermediate MOVE samples, never a DOWN or UP.
export class LiveTouch {
  pending = [];
  sending = false;
  sequence = 0;
  #enabled = false;
  revisions = new Map();

  constructor(api, device, signal, disconnect) {
    this.api = api;
    this.path = devicePath(device) + '/preview/touch';
    this.signal = signal;
    this.disconnect = disconnect;
  }

  get enabled() { return this.#enabled; }
  set enabled(ready) {
    this.#enabled = ready;
    if (!ready) {
      // An encoder restart can replace the control socket without changing
      // the video HTTP stream. Nothing queued belongs to the next socket.
      for (const item of this.pending.splice(0)) item.result.reject(Error('NATIVE_TOUCH_UNAVAILABLE'));
    }
  }

  push(reference, { gestureId, phase, x, y, conversationId, revision }) {
    if (!this.enabled || this.signal.aborted) throw Error('NATIVE_TOUCH_UNAVAILABLE');
    const body = { ...reference, gestureId, phase, x, y };
    // If DOWN never left this process, cancellation can drop the whole
    // contact without ever putting a finger on the phone.
    if (phase === 'cancel' && this.pending.some(p => p.body.phase === 'down' && p.body.gestureId === gestureId)) {
      this.pending = this.pending.filter(item => {
        if (item.body.gestureId !== gestureId) return true;
        item.result.resolve({});
        return false;
      });
      return Promise.resolve({});
    }
    if (phase === 'down' && conversationId) {
      body.conversationId = conversationId;
      body.conversationETag = revision;
    }
    const last = this.pending.at(-1);
    if (phase === 'move' && last?.body.phase === 'move' && last.body.gestureId === gestureId) {
      last.body = body;
      return last.result.promise;
    }
    if (this.pending.length >= 32) {
      this.disconnect();
      throw Error('DEVICE_BUSY');
    }
    const result = Promise.withResolvers();
    this.pending.push({ body, result, time: performance.now() });
    void this.drain();
    return result.promise;
  }

  async drain() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.pending.length) {
        const { body, result, time } = this.pending.shift();
        if (!this.enabled || this.signal.aborted || this.failedGesture === body.gestureId) {
          if (this.failedGesture === body.gestureId) result.resolve({});
          else result.reject(Error('NATIVE_TOUCH_UNAVAILABLE'));
          continue;
        }
        if (body.phase === 'down' && performance.now() - time > 500) {
          this.failedGesture = body.gestureId;
          result.reject(Error('STALE_OBSERVATION'));
          continue;
        }
        const { conversationId, conversationETag } = body;
        if (conversationId) {
          const known = this.revisions.get(conversationId);
          if (known && known.prior === conversationETag) body.conversationETag = known.revision;
          this.recording = { id: conversationId, prior: conversationETag };
        }
        body.sequence = ++this.sequence;
        try {
          // Reusing the HTTP connection keeps TLS setup off the move path.
          // A lost response must never cause an automatic retry.
          const reply = await this.api.json(this.path, {
            method: 'POST', body, signal: AbortSignal.any([this.signal, AbortSignal.timeout(2000)]),
          });
          if (reply.recorded && reply.chatId === this.recording?.id)
            this.revisions.set(reply.chatId, { prior: this.recording.prior, revision: reply.revision });
          result.resolve(reply);
        } catch (error) {
          this.failedGesture = body.gestureId;
          result.reject(Error(errorCode(error)));
          // Losing a response after DOWN means the service could be holding
          // a finger. Closing its preview cancels the contact on that device.
          if (!this.signal.aborted && (body.phase !== 'down' || !error.status || error.status >= 500))
            this.disconnect();
        }
      }
    } finally {
      this.sending = false;
    }
  }
}
