import { anonymousInput, isScreenContainer, screenAvailable } from '../../../dist/execution/step-model.js';
import { errorCode, runPath } from './requests.mjs';

export function blockedReason(metadata) {
  const screen = metadata?.screenState;
  if (screen?.lock === 'authentication') return 'DEVICE_AUTH_REQUIRED';
  if (metadata?.blockedReason) return metadata.blockedReason;
  // Legacy services expose native markers without the explicit read-only flag.
  if (metadata?.controls) {
    try {
      screenAvailable(metadata);
    } catch (error) {
      return errorCode(error);
    }
  }
  if (screen?.lock === 'swipe' || screen?.power === 'asleep') return 'DEVICE_LOCKED';
}

export async function readImage(api, signal, run, artifact) {
  if (!artifact || artifact.mediaType !== 'image/png') throw Error('SCREENSHOT_UNAVAILABLE');
  const path = runPath(run.id) + '/artifacts/' + encodeURIComponent(artifact.id);
  const response = await api.request(path, { headers: { Accept: 'image/png' }, signal });
  if (!response.headers.get('content-type')?.startsWith('image/png')) throw Error('API_INVALID_RESPONSE');
  return 'data:image/png;base64,' + Buffer.from(await response.arrayBuffer()).toString('base64');
}

export function formatFrame(image, artifact, metadata, capabilities) {
  const geometry = { width: metadata?.actionWidth, height: metadata?.actionHeight };
  const controls = metadata?.visualFallback ? [] : metadata?.controls || [];
  return {
    ...metadata,
    blockedReason: blockedReason(metadata),
    observedAt: metadata?.observedAt || artifact.observedAt || artifact.createdAt,
    observationTtlMs: capabilities?.limits?.observationTtlMs,
    image,
    controls: controls.filter((control) => !control.secret && !isScreenContainer(geometry, control)).map((control) => ({
      ...control, id: control.id || '',
      ...(anonymousInput(metadata, control) && { focusOnly: true }),
    })),
    controlsChangedDuringCapture: metadata?.stable === false,
    observationId: metadata?.stable ? metadata.observationId : undefined,
  };
}

// Each run owns one download and one replaceable request. Event processing never
// queues images behind slow network reads, and no frame can leak into another run.
export class RunPreview {
  #latest;
  #download;
  #pending;
  #shown;
  #closed = false;

  constructor(signal, read, display, fail) {
    this.signal = signal;
    this.read = read;
    this.display = display;
    this.fail = fail;
  }

  show(api, artifact, metadata) {
    if (this.#closed || this.signal.aborted || artifact?.kind !== 'screenshot') return;
    if (this.#shown?.id === artifact.id && (!metadata || this.#shown.verified)) return;
    this.#latest = { api, artifact, metadata };
    this.#pending ??= this.#drain();
  }

  async #drain() {
    await Promise.resolve();
    while (this.#latest && !this.#closed && !this.signal.aborted) {
      const { api, artifact } = this.#latest;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.signal]);
      this.#download = { id: artifact.id, controller };
      try {
        const image = this.#shown?.id === artifact.id ? this.#shown.image : await this.read(api, signal, artifact);
        if (signal.aborted || this.#latest?.artifact.id !== artifact.id) continue;
        // A terminal result can attach validation metadata while the PNG is in flight.
        const { metadata } = this.#latest;
        this.display(image, this.#latest.artifact, metadata);
        this.#shown = { id: artifact.id, image, verified: !!metadata };
      } catch (error) {
        if (!signal.aborted && this.#latest?.artifact.id === artifact.id) this.fail(error);
      } finally {
        if (this.#latest?.artifact.id === artifact.id) this.#latest = undefined;
        this.#download = undefined;
      }
    }
    this.#pending = undefined;
  }

  async finish(api, artifact, final) {
    if (artifact?.kind !== 'screenshot') return;
    const matches = final?.observedAt && final.observedAt === artifact.observedAt &&
      (!artifact.observationId || final.observationId === artifact.observationId);
    if (this.#download && this.#download.id !== artifact.id) this.#download.controller.abort();
    this.show(api, artifact, matches ? final : undefined);
    if (!this.#pending) return;
    // Allow the final frame to arrive before announcing completion, but never
    // make a task wait for the full artifact request timeout. The UI refreshes
    // when a current, verified frame was not delivered.
    let timer;
    try {
      await Promise.race([this.#pending, new Promise(resolve => { timer = setTimeout(resolve, 300); })]);
    } finally {
      clearTimeout(timer);
      this.close();
    }
  }

  close() {
    this.#closed = true;
    this.#download?.controller.abort();
    this.#latest = this.#shown = undefined;
  }
}
