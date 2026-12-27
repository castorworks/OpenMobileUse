import { t } from '../i18n/index.mjs';
import { createLiveDecoder } from './live-decoder.mjs';
import { bindLiveControls } from './live-controls.mjs';

// Live gestures and clipboard commands belong to the current stream. Only
// a separate capture can authorize paused controls or pending action review.
export function createLiveView(ui, { preview, renderFrame, message, refreshLibrary }, page = document) {
  const { $, api, state } = ui;
  const toggle = $('live-toggle');
  let owner, current, retryTimer, retryDelay = 0;
  let paused = false, stillOnly = false, unavailable, focused = true;
  const controls = bindLiveControls(ui, {
    preview, renderFrame, message, refreshLibrary, current: () => current,
    canInput: () => focused && !page.hidden,
  });

  function stop() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (!current) return;
    controls.cancel();
    const old = current;
    current = undefined;
    old.decoder.close();
    void api.livePreview('', old.id, false).catch(() => {});
  }

  function failed(stream, error) {
    if (current !== stream) return;
    stop();
    if (error === 'LIVE_PREVIEW_UNAVAILABLE' || error === 'FORBIDDEN') {
      unavailable = error === 'FORBIDDEN' ? 'liveForbidden' : 'liveUnavailable';
    } else {
      retryDelay = Math.min(10_000, retryDelay * 2 || 750);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        renderFrame();
      }, retryDelay);
    }
    renderFrame();
  }

  function useImages(stream) {
    if (current !== stream) return;
    if (stillOnly) return failed(stream, 'LIVE_PREVIEW_UNAVAILABLE');
    stop();
    stillOnly = true;
    renderFrame();
  }

  function start() {
    const stream = { id: crypto.randomUUID(), device: ui.selected };
    current = stream;
    stream.decoder = createLiveDecoder($('live-screen'), (format, resized, sequence) => {
      if (current !== stream) return;
      stream.displayedFrame = sequence;
      retryDelay = 0;
      if (stream.format === format && !resized) return;
      controls.cancel();
      stream.format = format;
      renderFrame();
    }, () => useImages(stream));
    void api.livePreview(stream.device, stream.id, stillOnly).catch(error => failed(stream, error.message));
  }

  const unsubscribe = api.onLivePreview(async message => {
    const stream = current;
    if (!stream || stream.id !== message.streamId || stream.device !== message.device) return;
    if (message.error) return failed(stream, message.error);
    // Capability changes are independent of the decoder's frame sequence.
    if (typeof message.nativeTouch === 'boolean') {
      stream.nativeTouch = message.nativeTouch;
      stream.clipboard = message.clipboard === true;
      stream.keyboard = message.keyboard === true;
      if (!stream.nativeTouch) controls.cancelTouch();
      renderFrame();
      return;
    }
    try {
      await stream.decoder.decode(message);
    } catch (error) {
      if (message.format === 'h264') useImages(stream);
      else failed(stream, error.message);
    } finally {
      // Acknowledge queued video chunks without waiting for decoder output.
      api.livePreviewAck(stream.id);
    }
  });

  function sync() {
    const s = state(), device = ui.devices.find(item => item.id === ui.selected);
    const target = device?.available && ui.model?.connectionStatus === 'online' ? s : undefined;
    if (target !== owner) {
      stop();
      owner = target;
      unavailable = undefined;
      stillOnly = paused = false;
      retryDelay = 0;
    }
    const review = s.reviewAfterRun || s.pendingActions.length || device?.needsReview;
    if (review) paused = true;
    else if (s.active) paused = false;
    const streaming = !!owner && !paused && !unavailable;
    if (!streaming || page.hidden) stop();
    else if (!current && !retryTimer) start();
    toggle.hidden = !owner || !!unavailable;
    toggle.disabled = !!(s.busy || s.active || review);
    toggle.textContent = t(paused ? 'resumeLive' : 'pauseLive');
    $('refresh').hidden = streaming;
    const interactive = controls.sync();
    return { streaming, interactive, focused, unavailable, nativeTouch: controls.nativeTouch(), clipboard: controls.clipboard(),
      keyboard: controls.keyboard(),
      paused: !!owner && paused && !unavailable, format: current?.format,
      connecting: retryDelay ? 'liveRetry' : 'liveConnecting' };
  }

  toggle.onclick = () => {
    if (toggle.hidden || toggle.disabled) return;
    ui.gesture = null;
    if (paused) {
      paused = false;
      owner.hit = owner.point = null;
      renderFrame();
      return;
    }
    // Invalidate even a recent task screenshot. Only the new capture may
    // authorize the first manual action after switching out of live mode.
    paused = true;
    preview.markFrame(ui.selected, null);
    return preview.refresh(ui.selected);
  };
  const keydown = event => { if (event.key === 'Escape') controls.cancel(); };
  // Some hosts deliver wheel events to an inactive window under the cursor.
  const focusChanged = event => {
    focused = event.type === 'focus';
    renderFrame();
  };
  page.addEventListener('keydown', keydown);
  page.addEventListener('visibilitychange', renderFrame);
  page.defaultView.addEventListener('blur', focusChanged);
  page.defaultView.addEventListener('focus', focusChanged);
  page.defaultView.addEventListener('resize', controls.cancel);
  page.defaultView.addEventListener('pagehide', () => {
    page.removeEventListener('keydown', keydown);
    page.removeEventListener('visibilitychange', renderFrame);
    page.defaultView.removeEventListener('blur', focusChanged);
    page.defaultView.removeEventListener('focus', focusChanged);
    page.defaultView.removeEventListener('resize', controls.cancel);
    unsubscribe();
    stop();
  }, { once: true });
  return {
    sync,
    get streaming() { return !!owner && !paused && !unavailable; },
    get displayedStream() { return current?.format && current.displayedFrame && current.device === ui.selected ? current.id : undefined; },
    get touching() { return controls.touching; },
  };
}
