import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../../desktop/renderer/state.mjs';
import { createStatus } from '../../desktop/renderer/components/status.mjs';
import { createFrameView } from '../../desktop/renderer/devices/frame.mjs';
import { createLiveView } from '../../desktop/renderer/devices/live.mjs';
import { createPreview } from '../../desktop/renderer/devices/preview.mjs';
import { actionObservation, canReview } from '../../desktop/renderer/devices/access.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { t } from '../../desktop/renderer/i18n/index.mjs';

const capture = id => ({ observationId: id, image: 'image-' + id, controls: [], stable: true });
const image = { format: 'jpeg', data: Uint8Array.of(1, 2, 3) };
const key = { format: 'h264', keyFrame: true, data: Uint8Array.of(0, 0, 0, 1, 0x67, 0x64, 0, 0x28) };

function stub(context, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  context.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
}

function desktop(context, overrides = {}) {
  const nodes = new Map(), calls = [], drawn = [], acks = [], actions = [], recordings = [];
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, style: {}, setAttribute() {}, removeAttribute() {},
      replaceChildren(...items) { this.options = items; },
    });
    return nodes.get(id);
  };
  const page = Object.assign(new EventTarget(), { defaultView: new EventTarget() });
  Object.assign($('canvas'), { clientWidth: 330, clientHeight: 630 });
  const canvas = $('live-screen');
  const rect = { left: 10, top: 20, width: 300, height: 600 };
  Object.assign(canvas, {
    getContext: () => ({ drawImage(frame) { drawn.push(frame); } }),
    getBoundingClientRect: () => ({ ...rect }),
    setPointerCapture() {},
    setAttribute(name, value) { this[name] = value; },
  });
  stub(context, 'ResizeObserver', class { observe() {} });
  stub(context, 'Option', class {});
  stub(context, 'createImageBitmap', async blob => ({
    type: blob.type, width: 600, height: 1200, close() { this.closed = true; },
  }));
  let send, emit;
  const ui = createSession({
    onLivePreview(fn) { send = fn; return () => { send = undefined; }; },
    async livePreview(device, streamId, stillOnly) { calls.push({ device, streamId, stillOnly }); },
    async liveAction(...args) { actions.push(args); return { result: { status: 'succeeded' } }; },
    livePreviewAck(id) { acks.push(id); },
    onEvent(fn) { emit = fn; },
    async refresh() { return { frame: capture('fresh'), unconfirmed: [] }; },
    ...overrides,
  }, $);
  ui.model = { connectionStatus: 'online' };
  ui.devices = ['first', 'second'].map(id => ({ id, available: true, platform: 'android' }));
  ui.selected = 'first';
  const render = createFrameView(ui), status = createStatus(ui);
  const preview = createPreview(ui, { renderFrame: render, render, status });
  ui.live = createLiveView(ui, {
    preview, renderFrame: render, message: status.message, refreshLibrary: (...args) => recordings.push(args),
  }, page);
  bindEvents(ui, { status, preview, render, refreshLibrary() {}, delay() {} });
  const hide = value => {
    page.hidden = value;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  context.after(() => page.defaultView.dispatchEvent(new Event('pagehide')));
  render();
  const pointer = { pointerId: 1, button: 0, clientX: 85, clientY: 170 };
  const click = (end = {}, start = {}) => {
    canvas.onpointerdown({ ...pointer, ...start });
    return canvas.onpointerup({ ...pointer, ...start, ...end });
  };
  return { ui, $, page, render, calls, drawn, acks, hide, preview, emit, actions, canvas, click, pointer, rect, recordings,
    frame: (message, session = calls.at(-1)) => send({ ...session, ...message }) };
}

function nativeDesktop(context, callback) {
  const touches = [], size = { displayWidth: 600, displayHeight: 1200 };
  stub(context, 'VideoDecoder', class {
    constructor(callbacks) { this.output = callbacks.output; }
    configure() {}
    decode({ timestamp }) { this.output({ ...size, timestamp, close() {} }); }
    close() {}
  });
  stub(context, 'EncodedVideoChunk', class { constructor(options) { Object.assign(this, options); } });
  const view = desktop(context, {
    async liveTouch(device, streamId, input) {
      touches.push({ device, streamId, ...input });
      return callback?.(input);
    },
  });
  return { ...view, touches, phases: () => touches.map(input => input.phase), size };
}

test('A task uses the same canvas as idle viewing but prevents live input', async context => {
  const { ui, $, calls, acks, frame, drawn, emit } = desktop(context);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].device, 'first');
  assert.equal($('frame-time').textContent, t('liveConnecting'));
  await frame(image);
  assert.equal($('live-screen').hidden, false);
  assert.equal($('manual-controls').dataset.live, 'true');
  assert.equal($('live-screen')['aria-disabled'], 'false');
  assert.equal($('foreground').textContent, 'MJPEG');
  assert.equal($('frame-time').textContent, t('liveVideo'));
  assert.equal($('live-screen').style.height, '600px');
  assert.equal($('geometry').textContent, '600 × 1200');
  emit({ type: 'run', device: 'first', record: { id: 'run', status: 'running' } });
  emit({ type: 'frame', device: 'first', runId: 'run', frame: capture('progress') });
  await frame({ ...image, format: 'png' });
  assert.equal($('frame-time').textContent, t('liveImages'));
  assert.equal($('live-toggle').disabled, true);
  assert.equal($('live-screen')['aria-disabled'], 'true');
  assert.equal($('screen').hidden, true);
  assert.equal(ui.displayedFrame, null);
  assert.equal(actionObservation(ui, 'tap'), undefined);
  assert.deepEqual(drawn.map(bitmap => bitmap.type), ['image/jpeg', 'image/png']);
  assert.ok(drawn.every(bitmap => bitmap.closed));
  assert.deepEqual(acks, [calls[0].streamId, calls[0].streamId]);
  assert.equal(calls.length, 1);
});

test('Pause requires a newly loaded observation, and resuming disables every manual credential', async context => {
  const pending = Promise.withResolvers();
  const { ui, $, calls, preview, frame } = desktop(context, { refresh: () => pending.promise });
  await frame(image);
  preview.markFrame('first', capture('before'));
  const toggle = $('live-toggle');
  const request = toggle.onclick();
  assert.equal(calls.at(-1).device, '');
  assert.equal(ui.state().frame, null);
  assert.equal($('live-screen').hidden, true);
  pending.resolve({ frame: capture('new'), unconfirmed: [] });
  await request;
  assert.equal(actionObservation(ui, 'tap'), undefined);
  $('shot').onload();
  assert.equal(actionObservation(ui, 'tap'), 'new');
  assert.equal($('refresh').hidden, false);
  assert.equal($('manual-controls').dataset.live, 'false');
  assert.equal(toggle.textContent, t('resumeLive'));
  toggle.onclick();
  assert.equal($('refresh').hidden, true);
  assert.notEqual(calls.at(-1).streamId, calls[0].streamId);
  for (const action of ['tap', 'back', 'swipe', 'input']) assert.equal(actionObservation(ui, action), undefined);
});

test('Pending actions and task takeover pause the stream before a manual decision', async context => {
  const { ui, $, preview, calls, emit, render } = desktop(context);
  preview.showRefresh('first', { frame: capture('review'), unconfirmed: [{ id: 'action' }] });
  assert.equal(calls.at(-1).device, '');
  assert.equal(canReview(ui), false);
  $('shot').onload();
  assert.equal(canReview(ui), true);
  assert.equal($('live-toggle').disabled, true);
  preview.showRefresh('first', { frame: capture('accepted'), unconfirmed: [] });
  const run = { id: 'run', mode: 'chat', status: 'running' };
  emit({ type: 'run', device: 'first', record: run });
  assert.equal(calls.at(-1).device, 'first');
  ui.state().takeoverRun = run.id;
  emit({ type: 'run', device: 'first', record: { ...run, status: 'cancelled' } });
  await new Promise(resolve => setImmediate(resolve));
  render();
  assert.equal(calls.at(-1).device, '');
  assert.equal($('live-toggle').textContent, t('resumeLive'));
  $('shot').onload();
  assert.equal(actionObservation(ui, 'tap'), 'fresh');
});

test('Device changes, backgrounding and service changes release sessions and discard late images', async context => {
  const { ui, calls, drawn, render, hide, frame } = desktop(context);
  const first = calls[0], queued = frame(image);
  ui.selected = 'second';
  render();
  await queued;
  await frame(image, first);
  assert.equal(drawn.length, 0);
  hide(true);
  hide(false);
  ui.model.connectionStatus = 'offline';
  render();
  ui.model.connectionStatus = 'online';
  render();
  ui.states.clear();
  render();
  ui.devices[1].available = false;
  render();
  assert.deepEqual(calls.map(item => item.device),
    ['first', '', 'second', '', 'second', '', 'second', '', 'second', '']);
  assert.equal(new Set(calls.map(item => item.streamId)).size, 5);
});

test('An interrupted view clears live status and reconnects. Older services keep manual screenshots', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui, $, calls, frame, preview } = desktop(context);
  await frame(image);
  await frame({ error: 'STREAM_ENDED' });
  assert.equal($('live-screen').hidden, true);
  assert.equal($('frame-time').textContent, t('liveRetry'));
  context.mock.timers.tick(800);
  assert.equal(calls.at(-1).device, 'first');
  assert.notEqual(calls.at(-1).streamId, calls[0].streamId);
  preview.markFrame('first', capture('legacy'));
  assert.equal($('shot').src, 'image-legacy');
  $('shot').onload();
  assert.equal(actionObservation(ui, 'tap'), undefined);
  await frame({ error: 'LIVE_PREVIEW_UNAVAILABLE' });
  context.mock.timers.tick(30_000);
  assert.equal(calls.at(-1).device, '');
  assert.equal($('live-toggle').hidden, true);
  assert.equal($('refresh').hidden, false);
  assert.equal($('shot').src, 'image-legacy');
  $('shot').onload();
  assert.equal(actionObservation(ui, 'tap'), 'legacy');
});

test('Annex B video uses the device profile and falls back to images after decoder failure', async context => {
  let video;
  stub(context, 'VideoDecoder', class {
    constructor(callbacks) { video = this; Object.assign(this, callbacks); }
    configure(config) { this.config = config; }
    decode(chunk) { this.chunk = chunk; }
    close() { this.state = 'closed'; }
  });
  stub(context, 'EncodedVideoChunk', class { constructor(options) { Object.assign(this, options); } });
  const { $, calls, drawn, frame, acks, click, actions } = desktop(context);
  await frame(key);
  assert.equal(video.config.codec, 'avc1.640028');
  assert.equal(video.chunk.type, 'key');
  assert.equal(acks.length, 1);
  const first = video.chunk.timestamp;
  await frame({ ...key, keyFrame: false });
  await click();
  assert.equal(actions.length, 0);
  const output = timestamp => video.output({ displayWidth: 1280, displayHeight: 720, timestamp, close() { this.closed = true; } });
  output(first);
  await click();
  assert.equal(actions[0][7], 1);
  output(video.chunk.timestamp);
  await click();
  assert.equal(actions[1][7], 2);
  assert.equal(drawn[0].closed, true);
  assert.equal($('frame-time').textContent, t('liveVideo'));
  assert.equal($('geometry').textContent, '1280 × 720');
  video.error();
  assert.equal(video.state, 'closed');
  assert.equal(calls.at(-1).stillOnly, true);
  await frame({ ...image, format: 'png' });
  assert.equal($('frame-time').textContent, t('liveImages'));
});

test('Hosts without WebCodecs request images and permission errors do not trigger reconnects', async context => {
  stub(context, 'VideoDecoder', undefined);
  const { $, frame, calls, render } = desktop(context);
  await frame(key);
  assert.equal(calls.at(-1).stillOnly, true);
  await frame({ error: 'FORBIDDEN' });
  render();
  assert.equal(calls.at(-1).device, '');
  assert.equal($('manual-hint').textContent, t('liveForbidden'));
  assert.equal($('live-toggle').hidden, true);
});

test('Tap, drag and back use the decoded size and active stream without pausing or recapturing', async context => {
  const { frame, click, actions, calls, $, ui, preview } = desktop(context);
  await click();
  assert.equal(actions.length, 0);
  preview.markFrame('first', capture('old'));
  await frame(image);
  await click();
  await click({ clientX: 235, clientY: 470 });
  await click({}, { button: 2 });
  await click({}, { ctrlKey: true });
  assert.deepEqual(actions.map(args => args[2]), [
    { action: 'tap', x: 0.25, y: 0.25 },
    { action: 'swipe', fromX: 0.25, fromY: 0.25, toX: 0.75, toY: 0.75 },
    { action: 'back' }, { action: 'back' },
  ]);
  assert.equal(calls.length, 1);
  for (const [device, stream, , width, height] of actions)
    assert.deepEqual([device, stream, width, height], ['first', calls[0].streamId, 600, 1200]);
  assert.equal(ui.state().frame, null);
  assert.equal($('live-screen').hidden, false);
  assert.equal($('manual-hint').textContent, t('liveGestures'));
});

test('Wheel input scrolls vertically, ignores pinch zoom and drops trackpad momentum', async context => {
  const { canvas, pointer, actions, frame } = desktop(context);
  let time = 0;
  stub(context, 'performance', { now: () => time });
  await frame({ ...image, format: 'png' });
  const wheel = { ...pointer, deltaY: 120, deltaX: 0, preventDefault() {} };
  await canvas.onwheel({ ...wheel, ctrlKey: true });
  await canvas.onwheel({ ...wheel, deltaX: 200 });
  await canvas.onwheel(wheel);
  time += 60;
  await canvas.onwheel(wheel);
  time += 300;
  await canvas.onwheel({ ...wheel, deltaY: -50 });
  assert.deepEqual(actions.map(args => args[2]), [
    { action: 'swipe', fromX: 0.25, fromY: 0.7, toX: 0.25, toY: 0.3 },
    { action: 'swipe', fromX: 0.25, fromY: 0.3, toX: 0.25, toY: 0.7 },
  ]);
});

test('Input is serialized while playback continues and optional recording stays bound to the chat', async context => {
  const sent = [], pending = Promise.withResolvers();
  const { ui, click, canvas, frame, recordings, calls, drawn } = desktop(context, {
    liveAction(...args) { sent.push(args); return pending.promise; },
  });
  Object.assign(ui.state(), { recordManual: true, chat: { id: 'chat', revision: 'etag' } });
  await frame(image);
  const request = click();
  await click();
  await frame({ ...image, format: 'png' });
  assert.equal(drawn.length, 2);
  assert.equal(canvas['aria-disabled'], 'true');
  assert.equal(canvas['aria-busy'], 'true');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(5), ['chat', 'etag', 1]);
  pending.resolve({ result: { status: 'succeeded' } });
  await request;
  assert.deepEqual(recordings, [['first', 'chat']]);
  assert.equal(canvas['aria-disabled'], 'false');
  assert.equal(canvas['aria-busy'], 'false');
  assert.equal(calls.length, 1);
});

test('Dismiss interrupted gestures across tasks, disconnects, device switches and geometry changes', async context => {
  const { ui, pointer, canvas, actions, rect, render, hide, click, frame, emit } = desktop(context);
  await frame(image);
  await click({ pointerId: 2 });
  await click({ clientX: 1000 });
  await click({}, { isPrimary: false });
  canvas.onpointerdown(pointer);
  canvas.onpointermove({ ...pointer, clientY: 40 });
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  canvas.onpointercancel();
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  rect.width = 270;
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  await frame({ ...image, format: 'png' });
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  hide(true);
  hide(false);
  await frame(image);
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  ui.selected = 'second';
  render();
  await frame(image);
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  emit({ type: 'run', device: 'second', record: { id: 'other', status: 'running' } });
  await canvas.onpointerup(pointer);
  await click();
  emit({ type: 'run', device: 'second', record: { id: 'other', status: 'succeeded' } });
  ui.devices[1].needsReview = true;
  await click();
  ui.devices[1].needsReview = false;
  await frame({ error: 'STREAM_ENDED' });
  await click();
  assert.deepEqual(actions, []);
});

test('A fresh capture clears a device scan’s busy flag after the active operation ends', async context => {
  const { ui, actions, frame, click, preview } = desktop(context);
  ui.devices[0].busy = true;
  await frame(image);
  await click();
  assert.equal(actions.length, 0);
  preview.showRefresh('first', { frame: capture('ready'), unconfirmed: [] });
  await click();
  assert.equal(actions.length, 1);
});

test('iOS uses the app’s navigation control instead of sending a system back gesture', async context => {
  const { ui, click, actions, frame, $ } = desktop(context);
  ui.devices[0].platform = 'ios';
  await frame(image);
  await click({}, { button: 2 });
  assert.equal(actions.length, 0);
  assert.equal($('notice').textContent, t('liveIosBack'));
  await click();
  assert.equal(actions.length, 1);
});

test('Lock state can be rechecked, stale gestures are not replayed and older services retain paused controls',
  async context => {
    const errors = ['DEVICE_LOCKED', undefined, 'STALE_OBSERVATION', 'LIVE_CONTROL_UNAVAILABLE'];
    let sent = 0;
    const { ui, click, frame, $, calls } = desktop(context, {
      async liveAction() {
        const reason = errors[sent++];
        if (reason) throw Error(reason);
        return { result: { status: 'succeeded' } };
      },
    });
    await frame(image);
    await click();
    assert.equal(ui.state().blockedReason, 'DEVICE_LOCKED');
    assert.match($('manual-hint').textContent, /DEVICE_LOCKED/);
    await click();
    assert.equal(ui.state().blockedReason, undefined);
    await click();
    assert.match($('notice').textContent, /STALE_OBSERVATION/);
    await click();
    await click();
    assert.equal(sent, 4);
    assert.equal(calls.length, 1);
    assert.match($('notice').textContent, /LIVE_CONTROL_UNAVAILABLE/);
    assert.equal($('live-toggle').disabled, false);
  });

test('An unknown live action outcome pauses for verification without retrying the gesture', async context => {
  let count = 0;
  const { click, frame, $, calls, ui } = desktop(context, {
    async liveAction() { count++; return { result: { status: 'needs_review', reason: 'ACTION_OUTCOME_UNKNOWN' } }; },
    async refresh() { return { frame: capture('verify'), unconfirmed: [{ id: 'pending' }] }; },
  });
  await frame(image);
  await click();
  await new Promise(resolve => setImmediate(resolve));
  await click();
  assert.equal(count, 1);
  assert.equal(calls.at(-1).device, '');
  assert.equal($('live-toggle').disabled, true);
  assert.equal(ui.state().pendingActions[0].id, 'pending');
});

test('skill recording on H.264 sends one checked step per completed gesture and restores native touch on pause', async context => {
  const { $, ui, canvas, frame, click, pointer, actions, touches, phases } = nativeDesktop(context);
  $('script-list').querySelectorAll = () => [];
  ui.workspaceMode = 'script';
  let paused = false;
  ui.recorder = {
    sync() {},
    recording: id => !paused && id === 'first',
    capture: (id, send) => send(true),
  };
  await frame(key);
  await frame({ nativeTouch: true });
  await click();
  await click({ clientY: 400 });
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  canvas.onpointerdown(pointer);
  now += 700;
  await canvas.onpointerup(pointer);
  canvas.onpointerdown(pointer);
  canvas.onpointercancel(pointer);
  await canvas.onpointerup(pointer);
  assert.deepEqual(actions.map(args => args[2].action), ['tap', 'swipe', 'longPress']);
  assert.ok(actions.every(args => args[8] === true && !args[5]));
  assert.deepEqual(touches, []);
  paused = true;
  await click();
  assert.deepEqual(phases(), ['down', 'up']);
  assert.equal(actions.length, 3);
});

test('Native touch follows the pointer immediately, including holds, repeated taps and delayed replies', async context => {
  const first = Promise.withResolvers();
  const { $, canvas, pointer, calls, frame, acks, touches, phases, click, actions, preview, ui } =
    nativeDesktop(context, () => first.promise);
  await frame({ nativeTouch: true });
  await click();
  assert.deepEqual(touches, []);
  assert.deepEqual(acks, []);
  preview.markFrame('first', capture('old'));
  await frame(key);
  assert.equal($('manual-hint').textContent, t('liveNativeGestures'));
  const held = canvas.onpointerdown(pointer);
  assert.equal(ui.state().frame, null);
  assert.equal(touches.length, 1);
  const { gestureId } = touches[0];
  assert.ok(gestureId);
  assert.deepEqual(touches[0], { device: 'first', streamId: calls[0].streamId, phase: 'down', gestureId,
    x: 0.25, y: 0.25, width: 600, height: 1200, frame: 1 });
  await frame({ ...key, keyFrame: false });
  assert.deepEqual(phases(), ['down']);
  canvas.onpointermove({ ...pointer, clientY: 320 });
  assert.deepEqual(phases(), ['down', 'move']);
  canvas.onpointermove({ ...pointer, clientX: 235 });
  canvas.onpointerup(pointer);
  click();
  click();
  assert.deepEqual(phases(), ['down', 'move', 'move', 'up', 'down', 'up', 'down', 'up']);
  assert.deepEqual(touches.slice(0, 4).map(({ x, y, frame }) => [x, y, frame]),
    [[0.25, 0.25, 1], [0.25, 0.5, 2], [0.75, 0.25, 2], [0.25, 0.25, 2]]);
  assert.deepEqual(touches.slice(0, 4).map(item => item.gestureId), Array(4).fill(gestureId));
  assert.equal(new Set(touches.map(item => item.gestureId)).size, 3);
  assert.equal(canvas['aria-disabled'], 'false');
  assert.equal(acks.length, 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(actions, []);
  first.resolve({});
  await held;
  await click({}, { button: 2 });
  await click({}, { ctrlKey: true });
  assert.deepEqual(actions.map(args => args[2]), [{ action: 'back' }, { action: 'back' }]);
  assert.equal(touches.length, 8);
});

test('Each interrupted touch ends once on the original device and never turns into a fallback tap', async context => {
  const { canvas, pointer, ui, touches, phases, calls, frame, actions, render, emit, page, size, hide, $ } =
    nativeDesktop(context);
  await frame(key);
  await frame({ nativeTouch: true });
  const interrupted = async interrupt => {
    const start = touches.length;
    await canvas.onpointerdown(pointer);
    await interrupt();
    await canvas.onpointerup(pointer);
    assert.deepEqual(phases().slice(start), ['down', 'cancel']);
    assert.deepEqual(touches.at(-1), { ...touches[start], phase: 'cancel', frame: touches.at(-1).frame });
  };
  await interrupted(() => canvas.onpointermove({ ...pointer, clientY: 2000 }));
  await interrupted(() => canvas.onpointermove({ ...pointer, buttons: 0 }));
  await interrupted(() => canvas.onpointerleave(pointer));
  await interrupted(() => canvas.onlostpointercapture(pointer));
  await interrupted(() => canvas.onpointercancel(pointer));
  await interrupted(() => page.defaultView.dispatchEvent(new Event('blur')));
  const before = touches.length;
  await canvas.onpointerdown(pointer);
  await canvas.onwheel({ ...pointer, deltaY: 120, preventDefault() {} });
  assert.equal(touches.length, before);
  page.defaultView.dispatchEvent(new Event('focus'));
  await interrupted(() => page.defaultView.dispatchEvent(new Event('resize')));
  await interrupted(() => page.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })));
  await interrupted(() => { size.displayWidth = 540; return frame(key); });
  await interrupted(() => frame({ nativeTouch: false }));
  await frame({ nativeTouch: true });
  await interrupted(() => $('live-toggle').onclick());
  $('live-toggle').onclick();
  await frame(key);
  await frame({ nativeTouch: true });
  await interrupted(() => hide(true));
  hide(false);
  await frame(key);
  await frame({ nativeTouch: true });
  await interrupted(() => { ui.selected = 'second'; render(); });
  const second = calls.at(-1);
  await frame(key);
  await frame({ nativeTouch: true });
  await frame({ nativeTouch: false }, calls[0]);
  await interrupted(() => emit({ type: 'run', device: 'second', record: { id: 'run', status: 'running' } }));
  assert.equal(touches.at(-1).streamId, second.streamId);
  await canvas.onpointerdown(pointer);
  assert.equal(touches.at(-1).phase, 'cancel');
  emit({ type: 'run', device: 'second', record: { id: 'run', status: 'succeeded' } });
  await interrupted(() => frame({ error: 'STREAM_ENDED' }));
  assert.deepEqual(actions, []);
});

test('Native wheel scroll animates a short drag, coalesces trackpad input and releases on blur', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0;
  stub(context, 'performance', { now: () => time });
  const { ui, canvas, pointer, page, frame, phases, touches, actions } = nativeDesktop(context);
  ui.devices[0].platform = 'harmony';
  await frame(key);
  await frame({ nativeTouch: true });
  const wheel = { ...pointer, deltaY: 120, preventDefault() {} };
  await canvas.onwheel(wheel);
  assert.deepEqual(phases(), ['down']);
  for (let i = 0; i < 6; ++i) {
    time += 20;
    context.mock.timers.tick(20);
    await canvas.onwheel(wheel);
  }
  assert.deepEqual(phases(), ['down', 'move', 'move', 'move', 'move', 'move', 'up']);
  assert.equal(touches[0].y, 0.7);
  assert.equal(touches.at(-1).y, 0.3);
  assert.ok(touches.every(({ x }) => x === 0.25));
  time += 200;
  await canvas.onwheel({ ...wheel, deltaY: -120 });
  context.mock.timers.tick(20);
  page.defaultView.dispatchEvent(new Event('blur'));
  context.mock.timers.tick(1000);
  assert.deepEqual(phases().slice(7), ['down', 'move', 'cancel']);
  assert.ok(touches.at(-1).y > touches[7].y);
  assert.deepEqual(actions, []);
});

test('Recording follows the chat at touch start and refreshes once after a burst', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let recorded = 0;
  const { $, ui, frame, click, touches, recordings } = nativeDesktop(context, ({ phase }) =>
    phase === 'up' && (++recorded <= 2 ? { recorded: true, revision: 'r' + recorded, chatId: 'chat' }
      : { recordingError: 'TOUCH_RECORDING_UNAVAILABLE' }));
  Object.assign(ui.state(), { recordManual: true, chat: { id: 'chat', revision: 'r0' } });
  await frame(key);
  await frame({ nativeTouch: true });
  await click();
  await click();
  assert.deepEqual(touches.map(({ conversationId, revision }) => [conversationId, revision]),
    [['chat', 'r0'], [undefined, undefined], ['chat', 'r1'], [undefined, undefined]]);
  assert.equal(ui.state().chat.revision, 'r2');
  assert.deepEqual(recordings, []);
  context.mock.timers.tick(400);
  assert.deepEqual(recordings, [['first', 'chat']]);
  await click();
  assert.match($('notice').textContent, /TOUCH_RECORDING_UNAVAILABLE/);
});

test('Native errors never replay input. A new capability event can restore direct touch', async context => {
  let error = 'NATIVE_TOUCH_UNAVAILABLE';
  const { canvas, pointer, frame, actions, phases, click, $, calls } = nativeDesktop(context, ({ phase }) => {
    if (phase === 'down' && error) throw Error(error);
  });
  await frame(key);
  await frame({ nativeTouch: true });
  await canvas.onpointerdown(pointer);
  await canvas.onpointerup(pointer);
  assert.deepEqual(phases(), ['down']);
  assert.deepEqual(actions, []);
  assert.match($('notice').textContent, /NATIVE_TOUCH_UNAVAILABLE/);
  await click();
  assert.deepEqual(actions.map(args => args[2]), [{ action: 'tap', x: 0.25, y: 0.25 }]);
  error = undefined;
  await frame({ nativeTouch: true });
  await click();
  assert.deepEqual(phases(), ['down', 'down', 'up']);
  error = 'ACTION_OUTCOME_UNKNOWN';
  await canvas.onpointerdown(pointer);
  await canvas.onpointerup(pointer);
  assert.equal(calls.at(-1).device, '');
  assert.deepEqual(phases(), ['down', 'down', 'up', 'down']);
  assert.equal(actions.length, 1);
});

test('Lock state requires a checked gesture before native input resumes, even on a capable stream', async context => {
  const { ui, frame, click, phases, actions, canvas, pointer, render, $ } = nativeDesktop(context);
  await frame(key);
  await frame({ nativeTouch: true });
  await canvas.onpointerdown(pointer);
  Object.assign(ui.state(), { blockedReason: 'DEVICE_LOCKED', diagnostic: { controllable: false } });
  render();
  await canvas.onpointerup(pointer);
  assert.deepEqual(phases(), ['down', 'cancel']);
  assert.match($('manual-hint').textContent, /DEVICE_LOCKED/);
  await click();
  assert.equal(actions.length, 1);
  assert.equal(ui.state().blockedReason, undefined);
  await click();
  assert.deepEqual(phases(), ['down', 'cancel', 'down', 'up']);
});

test('Coalesced move failures release the pointer once without retrying or masking the first error', async context => {
  const pending = Promise.withResolvers();
  const { canvas, pointer, frame, actions, phases, $ } = nativeDesktop(context, ({ phase }) => {
    if (phase === 'move') return pending.promise;
    if (phase === 'cancel') throw Error('NATIVE_TOUCH_UNAVAILABLE');
  });
  await frame(key);
  await frame({ nativeTouch: true });
  await canvas.onpointerdown(pointer);
  const first = canvas.onpointermove({ ...pointer, clientY: 240 });
  const second = canvas.onpointermove({ ...pointer, clientY: 250 });
  pending.reject(Error('STALE_OBSERVATION'));
  await Promise.all([first, second]);
  await canvas.onpointerup(pointer);
  assert.deepEqual(phases(), ['down', 'move', 'move', 'cancel']);
  assert.deepEqual(actions, []);
  assert.match($('notice').textContent, /STALE_OBSERVATION/);
});

test('Native touch is never used for iOS or image streams', async context => {
  const { ui, frame, click, touches, actions } = nativeDesktop(context);
  ui.devices[0].platform = 'ios';
  await frame({ nativeTouch: true });
  await frame(key);
  await click();
  await frame(image);
  ui.devices[0].platform = 'android';
  await click();
  assert.deepEqual(touches, []);
  assert.equal(actions.length, 2);
});
