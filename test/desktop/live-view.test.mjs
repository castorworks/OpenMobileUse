import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../../desktop/renderer/state.mjs';
import { createStatus } from '../../desktop/renderer/components/status.mjs';
import { createFrameView } from '../../desktop/renderer/devices/frame.mjs';
import { createLiveView } from '../../desktop/renderer/devices/live.mjs';
import { createPreview } from '../../desktop/renderer/devices/preview.mjs';
import { createDevices } from '../../desktop/renderer/devices/list.mjs';
import { actionObservation, canReview, deviceBadge } from '../../desktop/renderer/devices/access.mjs';
import { bindManualControls } from '../../desktop/renderer/devices/manual.mjs';
import { createSettings } from '../../desktop/renderer/settings/dialog.mjs';
import { formatFrame } from '../../desktop/main/workbench/preview.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { t, translatePage } from '../../desktop/renderer/i18n/index.mjs';
import { createRecorder } from '../../desktop/renderer/guides/recorder.mjs';
import { guideRequest } from '../../dist/guides/evidence.js';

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
      dataset: {}, style: {}, setAttribute() {}, removeAttribute() {}, toggleAttribute() {},
      replaceChildren(...items) { this.options = items; },
    });
    return nodes.get(id);
  };
  const page = Object.assign(new EventTarget(), { defaultView: new EventTarget() });
  nodes.set('live-keyboard', Object.assign(new EventTarget(), {
    style: {}, focus() { page.activeElement = this; },
  }));
  Object.assign($('canvas'), { clientWidth: 330, clientHeight: 630 });
  const canvas = $('live-screen');
  const rect = { left: 10, top: 20, width: 300, height: 600 };
  Object.assign(canvas, {
    focus() { page.activeElement = this; },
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
  const pointer = { pointerId: 1, button: 0, clientX: 85, clientY: 170, preventDefault() {} };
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

test('Visual mode sends live touches directly and keeps text transfers off until a native observation', async context => {
  const { ui, $, preview, frame, click, canvas, pointer, touches, actions } = nativeDesktop(context);
  ui.api.liveClipboard = ui.api.liveKeyboard = () => assert.fail('Unexpected keyboard or clipboard transfer');
  await frame(key);
  await frame({ nativeTouch: true, keyboard: true, clipboard: true });
  preview.markFrame('first', { ...capture('fallback'), visualFallback: true });
  assert.deepEqual(deviceBadge(ui.devices[0], ui.state()), ['ready', t('visualMode')]);
  assert.equal($('foreground').textContent, 'Visual mode · H.264');
  assert.equal($('live-keyboard').hidden, true);
  assert.equal(canvas.tabIndex, -1);
  await click();
  await canvas.onpointerdown(pointer);
  await frame(key);
  await canvas.onpointermove({ ...pointer, buttons: 1, clientY: 320 });
  await canvas.onpointerup({ ...pointer, clientY: 320 });
  assert.deepEqual(touches.map(({ phase, x, y }) => [phase, x, y]), [
    ['down', 0.25, 0.25], ['up', 0.25, 0.25],
    ['down', 0.25, 0.25], ['move', 0.25, 0.5], ['up', 0.25, 0.5],
  ]);
  assert.deepEqual(actions, []);
  assert.equal($('live-keyboard').hidden, true);
  ui.api.liveAction = async (_, __, step) => {
    assert.deepEqual(step, { action: 'back' });
    return { result: { status: 'succeeded', directInput: true } };
  };
  await click({}, { button: 2 });
  assert.equal($('foreground').textContent, 'Visual mode · H.264');
  assert.equal($('live-keyboard').hidden, true);
  ui.state().diagnostic = { controllable: false };
  await click();
  assert.deepEqual(touches.slice(5).map(touch => touch.phase), ['down', 'up']);
  assert.equal($('live-keyboard').hidden, true);
  preview.markFrame('first', capture('native'));
  assert.equal($('foreground').textContent, 'H.264');
  assert.equal($('live-keyboard').hidden, false);
  assert.equal(canvas.tabIndex, 0);
});

test('Paused visual capture authorizes coordinates only after display and never sends text or a stale selector', async context => {
  const visual = formatFrame('png', {}, {
    ...capture('visual'), visualFallback: true, actionWidth: 600, actionHeight: 1200,
    controls: [{ id: 'old', role: 'Button', enabled: true, labels: [], bounds: { x: 5, y: 5, width: 300, height: 600 } }],
  });
  const actions = [];
  const { ui, $, preview, render, rect, pointer } = desktop(context, {
    async refresh() { return { frame: visual, unconfirmed: [] }; },
    async action(...args) { actions.push(args); return { result: { status: 'succeeded' }, frame: capture('native') }; },
  });
  bindManualControls(ui, { preview, renderFrame: render, message: createStatus(ui).message });
  await $('live-toggle').onclick();
  assert.equal(actionObservation(ui, 'tap'), undefined);
  $('shot').onload();
  assert.deepEqual(visual.controls, []);
  assert.equal($('control').options[0].textContent, 'Select a point on the screenshot');
  assert.equal(actionObservation(ui, 'swipe'), 'visual');
  $('text').value = 'private';
  $('text').oninput();
  for (const id of ['text', 'input', 'control']) assert.equal($(id).disabled, true);
  await $('input').onclick();
  Object.assign($('screen'), { getBoundingClientRect: () => rect, setPointerCapture() {} });
  $('screen').onpointerdown(pointer);
  $('screen').onpointerup(pointer);
  await $('tap').onclick();
  assert.deepEqual(actions.map(args => args.slice(0, 3)), [['first', { action: 'tap', x: 0.25, y: 0.25 }, 'visual']]);
  $('shot').onload();
  assert.equal($('control').disabled, false);
  assert.equal($('text').disabled, false);
  assert.equal(deviceBadge(ui.devices[0], ui.state())[1], t('ready'));
  preview.markFrame('first', { ...visual, blockedReason: 'SENSITIVE_OR_BLOCKED_SCREEN' });
  $('shot').onload();
  assert.equal(actionObservation(ui, 'tap'), undefined);
  assert.equal(deviceBadge(ui.devices[0], ui.state())[0], 'warning');
});

test('Diagnostics describe visual mode in both languages and invalidate a paused frame from another mode', async context => {
  const page = { documentElement: {}, querySelectorAll: () => [], createElement: () => ({}) };
  stub(context, 'document', page);
  context.after(() => translatePage('en', page));
  const { ui, $, preview } = desktop(context, {
    async probe() { return { controllable: true, visualFallback: true, probes: [{ stage: 'observation', ok: true }], unconfirmed: [] }; },
  });
  createSettings(ui, { ...preview, deviceList: {}, status: createStatus(ui) });
  $('dialog').showModal = () => {};
  for (const [language, mode] of [['en', 'Visual mode'], ['zh-CN', '视觉模式']]) {
    translatePage(language, page);
    preview.markFrame('first', language === 'en' ? capture('old') :
      { ...capture('blocked'), visualFallback: true, blockedReason: 'DEVICE_LOCKED' });
    await $('diagnose').onclick();
    assert.equal(ui.state().frame, null);
    assert.equal(ui.state().blockedReason, undefined);
    assert.deepEqual(deviceBadge(ui.devices[0], ui.state()), ['ready', mode]);
    assert.ok($('diagnostic-content').options.some(row => row.textContent.includes(mode)));
  }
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

test('A reconnected phone restores live input once, ignoring a capture from before disconnect', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui, $, page, preview, render, frame, calls, click, phases } = nativeDesktop(context);
  const s = ui.state(), status = createStatus(ui);
  const chat = { id: 'current', revision: 'v1', turns: [{ status: 'failed', reason: 'DEVICE_OFFLINE' }] };
  s.chat = chat;
  s.draft = 'Unsent draft';
  const phone = { ...ui.devices[0], state: 'available' }, other = ui.devices[1];
  let device = phone;
  ui.api.devices = async () => ({ devices: [{ ...device }, other] });
  const pending = Promise.withResolvers();
  let reads = 0;
  ui.api.refresh = async () => ++reads === 1 ? pending.promise :
    { frame: { image: 'moving-video', controls: [], stable: false, visualFallback: true }, unconfirmed: [] };
  ui.api.start = context.mock.fn();
  const list = createDevices(ui, { status, ...preview, render() { render(); status.renderNotice(); } });
  const poll = async changes => {
    device = { ...phone, ...changes };
    context.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  list.watch(page);
  preview.markFrame('first', capture('old'));
  const previous = preview.refresh();
  await poll({ available: false, state: 'driver_unavailable', errorCode: 'DEVICE_SESSION_CLOSE_FAILED' });
  assert.equal($('empty-label').textContent, 'Session cleanup pending');
  assert.match($('notice').textContent, /Connection diagnostics/);
  assert.equal($('chat-resume').disabled, true);
  assert.equal(s.frame, null);
  assert.equal(calls.at(-1).device, '');
  await poll({ available: false, state: 'offline', errorCode: 'DEVICE_SESSION_CLOSE_FAILED' });
  assert.equal($('empty-label').textContent, 'Offline');
  assert.match($('notice').textContent, /DEVICE_OFFLINE/);
  await poll({ busy: true });
  assert.equal(ui.devices[0].busy, true);
  assert.equal(calls.at(-1).device, 'first');
  pending.resolve({ frame: capture('stale'), unconfirmed: [{ id: 'stale' }] });
  await previous;
  assert.equal(s.frame, null);
  assert.deepEqual(s.pendingActions, []);
  assert.equal(reads, 1);
  await poll({ busy: false });
  assert.equal(s.frame.image, 'moving-video');
  assert.deepEqual(s.diagnostic, { controllable: true, visualFallback: true });
  assert.equal(s.chat, chat);
  assert.equal(s.draft, 'Unsent draft');
  assert.equal(ui.api.start.mock.callCount(), 0);
  await frame(key);
  await frame({ nativeTouch: true });
  assert.equal($('chat-resume').disabled, false);
  chat.turns[0] = { status: 'failed', reason: 'DEVICE_ERROR', historyError: 'DEVICE_SESSION_CLOSE_FAILED' };
  render();
  assert.equal($('chat-resume').disabled, false);
  assert.equal($('notice').hidden, true);
  await click();
  assert.deepEqual(phases(), ['down', 'up']);
  await poll({ busy: false });
  assert.equal(reads, 2);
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

test('Switching from Harmony screenshots to video keeps the display size and never replays a rejected swipe', async context => {
  const { ui, $, canvas, click, frame, size, phases } = nativeDesktop(context);
  ui.devices[0].platform = 'harmony';
  const pending = Promise.withResolvers(), steps = [];
  ui.api.liveAction = async (_, __, step) => {
    steps.push(step);
    return pending.promise;
  };
  await frame({ ...image, format: 'png' });
  const original = { ...canvas.style };
  const swipe = click({ clientX: 85 }, { clientX: 195 });
  size.displayWidth = 300;
  size.displayHeight = 600;
  await frame(key);
  await frame({ nativeTouch: true });
  $('phone-tools').scrollTop = 60;
  pending.reject(Error('STALE_OBSERVATION'));
  await swipe;
  assert.deepEqual(canvas.style, original);
  assert.equal($('geometry').textContent, '300 × 600');
  assert.equal($('notice').textContent, t('livePreviewChanged'));
  assert.equal($('notice').dataset.tone, 'warning');
  assert.equal($('phone-tools').scrollTop, 0);
  $('phone-tools').scrollTop = 30;
  createStatus(ui).renderNotice();
  assert.equal($('phone-tools').scrollTop, 30);
  assert.deepEqual(steps.map(step => step.action), ['swipe']);
  assert.deepEqual(phases(), []);
  await click();
  assert.deepEqual(phases(), ['down', 'up']);
  assert.equal($('notice').hidden, true);
});

test('An unknown live action outcome pauses for verification without retrying the gesture', async context => {
  let count = 0;
  const { click, frame, $, calls, ui } = desktop(context, {
    async liveAction() { count++; return { result: { status: 'failed', reason: 'ACTION_OUTCOME_UNKNOWN' } }; },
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

test('skill recording without a native channel keeps the checked fallback for completed gestures', async context => {
  const { $, ui, canvas, frame, click, pointer, actions, touches, phases } = nativeDesktop(context);
  ui.workspaceMode = 'guide';
  let paused = false;
  ui.recorder = {
    sync() {},
    recording: id => !paused && id === 'first',
    capture: (id, send) => send(true),
  };
  await frame(key);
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
  await frame({ nativeTouch: true });
  await click();
  assert.deepEqual(phases(), ['down', 'up']);
  assert.equal(actions.length, 3);
});

async function recordingDesktop(context, callback) {
  const view = nativeDesktop(context, callback);
  const { $, ui, frame } = view;
  stub(context, 'document', { createElement: () => ({ append() {}, toggleAttribute() {}, remove() {}, replaceWith() {} }) });
  $('rec-steps').append = () => {};
  ui.workspaceMode = 'guide';
  const drafts = [];
  ui.guides = { learn: draft => drafts.push(draft), sync() {} };
  ui.recorder = createRecorder(ui, { switchMode() {} });
  context.after(() => ui.recorder.reset());
  await frame(key);
  await frame({ nativeTouch: true });
  ui.recorder.beginGuide('Find a contact');
  return { ...view, drafts };
}

test('Visual mode blocks recorded text entry without preventing navigation or recording gestures', async context => {
  const { $, preview } = await recordingDesktop(context);
  preview.markFrame('first', { ...capture('visual'), visualFallback: true });
  $('rec-text').value = 'private';
  for (const mode of ['replace', 'append']) {
    $('rec-action').value = mode;
    $('rec-action').onchange();
    assert.equal($('rec-add').disabled, true);
    assert.equal($('rec-text').disabled, true);
    assert.equal($('rec-action').disabled, false);
    assert.equal($('rec-home').disabled, false);
    await $('rec-entry').onsubmit({ preventDefault() {} });
  }
  preview.markFrame('first', capture('native'));
  assert.equal($('rec-text').disabled, false);
  assert.equal($('rec-add').disabled, false);
});

test('direct Android fallback records the pre-tap image without delaying input or sending a second gesture', async context => {
  const { $, ui, canvas, click, frame, touches, drafts } = await recordingDesktop(context);
  await frame({ nativeTouch: false });
  const target = Promise.withResolvers(), recognized = [], sent = [];
  let picture = 1;
  canvas.toBlob = resolve => resolve(new Blob([Uint8Array.of(picture)]));
  ui.api.identifySkillTap = (bytes, point) => {
    recognized.push([new Uint8Array(bytes)[0], point]);
    return target.promise;
  };
  ui.api.liveAction = async (_, __, step) => {
    picture++;
    sent.push(step);
    return { result: { status: 'succeeded', directInput: true, skillStep: { ...step, inApp: 'demo.app' } } };
  };
  await click();
  await click({ clientY: 400 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recognized, [[1, { x: .25, y: .25 }]]);
  assert.deepEqual(sent.map(step => step.action), ['tap', 'swipe']);
  assert.deepEqual(touches, []);
  const finished = $('rec-finish').onclick();
  assert.equal(drafts.length, 0);
  target.resolve({ action: 'tapScreenText', text: 'Search' });
  await finished;
  assert.deepEqual(drafts[0].steps, [
    { action: 'tapScreenText', text: 'Search', inApp: 'demo.app' },
    { ...sent[1], inApp: 'demo.app' },
  ]);
});

test('fallback recognition leaves checked taps and existing selectors alone, and keeps the point on failure', async context => {
  const { $, ui, canvas, click, frame, drafts } = await recordingDesktop(context);
  await frame({ nativeTouch: false });
  const point = { action: 'tap', x: .25, y: .25, inApp: 'demo.app' };
  const selector = { action: 'tap', id: 'search', inApp: 'demo.app' };
  const replies = [{ skillStep: point }, { skillStep: selector, directInput: true },
    { skillStep: point, directInput: true }];
  let calls = 0;
  canvas.toBlob = resolve => resolve(new Blob(['frame']));
  ui.api.identifySkillTap = async () => { calls++; throw Error('SCREEN_TEXT_UNAVAILABLE'); };
  ui.api.liveAction = async () => ({ result: { status: 'succeeded', ...replies.shift() } });
  await click();
  await click();
  await click();
  await $('rec-finish').onclick();
  assert.equal(calls, 1);
  assert.deepEqual(drafts[0].steps, [point, selector, point]);
});

test('live skill recording accepts a burst during delayed acknowledgements and recognition, in pointer order', async context => {
  const acknowledgements = [], targets = [];
  const { $, ui, canvas, click, touches, actions, drafts } = await recordingDesktop(context, ({ phase }) => {
    if (phase !== 'up') return;
    const reply = Promise.withResolvers();
    acknowledgements.push(reply);
    return reply.promise;
  });
  let picture = 0;
  canvas.toBlob = resolve => resolve(new Blob([Uint8Array.of(picture)]));
  ui.api.identifySkillTap = (bytes, point) => {
    const job = Promise.withResolvers();
    targets.push({ job, picture: new Uint8Array(bytes)[0], point });
    return job.promise;
  };
  const presses = [];
  for (picture = 0; picture < 25; picture++) {
    presses.push(click({}, { clientX: 40 + picture * 10 }));
    assert.equal(touches.length, (picture + 1) * 2);
    assert.ok(touches.at(-2).recordSkill);
    assert.equal(ui.state().busy, false);
  }
  assert.deepEqual(actions, []);
  for (const ack of acknowledgements.slice(1).reverse()) ack.resolve({});
  await Promise.all(presses.slice(1));
  assert.equal($('rec-finish').disabled, false);
  const finished = $('rec-finish').onclick();
  assert.equal(drafts.length, 0);
  acknowledgements[0].resolve({});
  await presses[0];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(targets.length, 8);
  assert.equal(drafts.length, 0);
  for (const { job, picture: i, point } of targets.reverse()) {
    assert.equal(point.x, (30 + i * 10) / 300);
    if (i % 2) job.reject(Error('SCREEN_TEXT_UNAVAILABLE'));
    else job.resolve({ action: 'tapScreenText', text: 'key' + i });
  }
  await finished;
  const { steps } = drafts[0];
  assert.equal(steps.length, 25);
  for (const [i, step] of steps.entries()) {
    if (i < 8 && !(i % 2)) assert.equal(step.text, 'key' + i);
    else assert.deepEqual(step, { action: 'tap', x: (30 + i * 10) / 300, y: 0.25 });
  }
});

test('live skill recording preserves long presses, swipes and native selectors, skips cancelled and paused touches', async context => {
  const tap = { action: 'tap', id: 'search', inApp: 'demo.app' };
  const { $, canvas, pointer, click, actions, drafts, phases } = await recordingDesktop(context, () =>
    ({ skillContext: { tap, inApp: tap.inApp, screen: { width: 1080, height: 2160, rotation: 0, anchors: [] } } }));
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  await click();
  await canvas.onpointerdown(pointer);
  now += 700;
  await canvas.onpointerup(pointer);
  await canvas.onpointerdown(pointer);
  now += 110;
  await canvas.onpointermove({ ...pointer, clientY: 300 });
  await canvas.onpointerup({ ...pointer, clientY: 420 });
  await canvas.onpointerdown(pointer);
  await canvas.onpointercancel(pointer);
  $('rec-pause').onclick();
  await click();
  await $('rec-finish').onclick();
  assert.deepEqual(actions, []);
  assert.deepEqual(phases(), ['down', 'up', 'down', 'up', 'down', 'move', 'up', 'down', 'cancel', 'down', 'up']);
  const { steps } = drafts[0];
  assert.deepEqual(steps.map(s => s.action), ['tap', 'longPress', 'swipe']);
  assert.deepEqual(steps[0], tap);
  assert.equal(steps[1].screen.width, 1080);
  assert.equal(steps[2].durationMs, 110);
});

test('a late target cannot restore an undone step or change a restarted recording', async context => {
  const { $, ui, canvas, click, drafts } = await recordingDesktop(context);
  const target = Promise.withResolvers();
  canvas.toBlob = resolve => resolve(new Blob(['old']));
  ui.api.identifySkillTap = () => target.promise;
  await click();
  await new Promise(resolve => setImmediate(resolve));
  $('rec-undo').onclick();
  assert.equal($('rec-finish').disabled, true);
  await click();
  $('rec-restart').onclick();
  await click({ clientY: 440 });
  target.resolve({ action: 'tapScreenText', text: 'old' });
  await $('rec-finish').onclick();
  assert.deepEqual(drafts[0].steps.map(step => step.action), ['swipe']);
});

test('finishing a native draft bounds recognition time and ignores late results', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { $, ui, canvas, click, drafts } = await recordingDesktop(context);
  const slow = Promise.withResolvers();
  canvas.toBlob = resolve => resolve(new Blob(['frozen']));
  ui.api.identifySkillTap = () => slow.promise;
  await click();
  await new Promise(resolve => setImmediate(resolve));
  const finished = $('rec-finish').onclick();
  context.mock.timers.tick(4000);
  await finished;
  assert.deepEqual(drafts[0].steps, [{ action: 'tap', x: 0.25, y: 0.25 }]);
  slow.resolve({ action: 'tapScreenText', text: 'too late' });
  await new Promise(resolve => setImmediate(resolve));
  await $('rec-finish').onclick();
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].steps, [{ action: 'tap', x: 0.25, y: 0.25 }]);
});

test('a refused native press neither records nor retries and a protected screen never reaches OCR', async context => {
  let refused = true;
  const { $, ui, canvas, click, actions, phases, drafts } = await recordingDesktop(context, ({ phase }) => {
    if (refused && phase === 'down') throw Error('DEVICE_BUSY');
    if (phase === 'up') return { recordingError: 'SENSITIVE_OR_BLOCKED_SCREEN' };
  });
  let calls = 0;
  canvas.toBlob = resolve => resolve(new Blob(['private']));
  ui.api.identifySkillTap = () => calls++;
  await click();
  refused = false;
  await click();
  await $('rec-finish').onclick();
  assert.equal(calls, 0);
  assert.equal(ui.state().blockedReason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.deepEqual(drafts, []);
  assert.deepEqual(actions, []);
  assert.deepEqual(phases(), ['down', 'up', 'down', 'up']);
});

async function recordingKeyboard(context) {
  const view = await recordingDesktop(context);
  const { ui, $, frame } = view;
  const keyboard = [], clipboard = [];
  ui.api.liveKeyboard = async (_device, _stream, command) => { keyboard.push(command); };
  ui.api.liveClipboard = async (_device, _stream, command) => {
    clipboard.push(command);
    if (command.recordSkill) return { text: '张三' };
  };
  await frame({ nativeTouch: true, clipboard: true, keyboard: true });
  const editor = $('live-keyboard');
  return { ...view, editor, keyboard, clipboard,
    type: data => editor.oninput({ inputType: 'insertText', data }),
    press: (key, props) => editor.onkeydown({ key, ...props, preventDefault() {} }),
  };
}

test('a skill records committed text and the paste receipt once, with edits and no extra device actions', async context => {
  const { $, click, drafts, editor, keyboard, clipboard, actions, type, press } = await recordingKeyboard(context);
  await click();
  await type('A');
  editor.dispatchEvent(new Event('compositionstart'));
  editor.oninput({ inputType: 'insertCompositionText', isComposing: true, data: 'nihao' });
  editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: '你好' }));
  await press('v', { ctrlKey: true });
  await type('👩‍💻');
  await press('Backspace');
  await press('ArrowLeft');
  await type('小');
  await press('Home');
  await press('Delete');
  await press('End');
  await type('！');
  await press('c', { ctrlKey: true });
  await press('Enter');
  await type('旧内容');
  await press('a', { metaKey: true });
  await press('v', { metaKey: true });
  await $('rec-finish').onclick();
  assert.deepEqual(clipboard.map(item => [item.action, item.recordSkill]),
    [['paste', true], ['copy', undefined], ['paste', true]]);
  assert.deepEqual(keyboard.map(item => item.text ?? item.key),
    ['A', '你好', '👩‍💻', 'Backspace', 'ArrowLeft', '小', 'Home', 'Delete', 'End', '！', 'Enter', '旧内容', 'SelectAll']);
  assert.deepEqual(actions, []);
  assert.deepEqual(drafts[0].steps, [
    { action: 'tap', x: 0.25, y: 0.25 },
    { action: 'input', text: '你好张小三！', replace: false },
    { action: 'input', text: '张三', replace: true },
  ]);
  const request = guideRequest('查找张三', drafts[0]);
  assert.deepEqual(request.recording.steps, [{ action: 'tap' }, { action: 'input' }, { action: 'input' }]);
  assert.doesNotMatch(JSON.stringify(request), /张|你好|旧内容|nihao/);
});

test('finishing waits for keyboard and paste replies and keeps the original order around taps', async context => {
  const { $, ui, click, drafts, type, press } = await recordingKeyboard(context);
  const pending = [], paste = Promise.withResolvers();
  ui.api.liveKeyboard = () => {
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  };
  ui.api.liveClipboard = () => paste.promise;
  await click();
  const first = type('1'), second = type('2');
  await click();
  const last = press('v', { ctrlKey: true });
  const finish = $('rec-finish').onclick();
  pending[1].resolve();
  await second;
  paste.resolve({ text: 'a\nb' });
  await last;
  assert.equal(drafts.length, 0);
  pending[0].resolve();
  await Promise.all([first, finish]);
  assert.deepEqual(drafts[0].steps.map(step => step.text ?? step.action), ['tap', '12', 'tap', 'a\nb']);
});

test('a clipboard-only preview records the sent paste but ignores a missing receipt and a cancelled draft', async context => {
  const { $, ui, frame, canvas, drafts, click } = await recordingDesktop(context);
  const deferred = Promise.withResolvers();
  const replies = [deferred.promise, undefined, { text: '  新的内容\n第二行  ' }];
  const transfers = [];
  ui.api.liveClipboard = async (_device, _stream, command) => {
    transfers.push(command);
    return replies.shift();
  };
  await frame({ nativeTouch: true, clipboard: true });
  await click();
  const paste = () => canvas.onkeydown({ key: 'v', metaKey: true, preventDefault() {} });
  const old = paste();
  $('rec-cancel').onclick();
  ui.recorder.beginGuide('new demo');
  deferred.resolve({ text: 'previous demo' });
  await old;
  await paste();
  assert.equal($('rec-finish').disabled, true);
  assert.ok($('rec-feedback').textContent.includes(t('recMissed')));
  await paste();
  await $('rec-finish').onclick();
  assert.deepEqual(transfers.map(command => command.recordSkill), [true, true, true]);
  assert.deepEqual(drafts[0].steps, [{ action: 'input', text: '  新的内容\n第二行  ', replace: false }]);
});

test('pausing, undo, failed transfers and a restarted demonstration isolate recorded text', async context => {
  const { $, ui, click, clipboard, drafts, type, press } = await recordingKeyboard(context);
  await click();
  const gate = Promise.withResolvers();
  const send = ui.api.liveKeyboard;
  ui.api.liveKeyboard = () => gate.promise;
  const previous = type('old');
  $('rec-restart').onclick();
  gate.resolve();
  await previous;
  ui.api.liveKeyboard = send;
  await type('x');
  await press('Backspace');
  assert.equal($('rec-finish').disabled, true);
  await type('kept');
  $('rec-pause').onclick();
  await type('private');
  await press('v', { ctrlKey: true });
  assert.equal(clipboard[0].recordSkill, undefined);
  $('rec-pause').onclick();
  await type('gone');
  await press('v', { ctrlKey: true });
  $('rec-undo').onclick();
  ui.api.liveKeyboard = async () => { throw Error('DEVICE_BUSY'); };
  await type('failed');
  ui.api.liveClipboard = async () => { throw Error('CLIPBOARD_EMPTY'); };
  await press('v', { ctrlKey: true });
  await $('rec-finish').onclick();
  assert.deepEqual(drafts[0].steps, [{ action: 'input', text: 'kept', replace: false }]);
});

test('The focused live screen sends one clipboard shortcut for Ctrl or Command without recording chat text', async context => {
  const { ui, $, frame, canvas, click, page, calls, actions, recordings } = nativeDesktop(context);
  const sent = [];
  ui.api.liveClipboard = async (...args) => { sent.push(args); };
  const keydown = (key, modifiers) => canvas.onkeydown({ key, ...modifiers, preventDefault() { this.prevented = true; } });
  await frame(key);
  await frame({ nativeTouch: true, clipboard: true });
  assert.equal(canvas.tabIndex, 0);
  assert.match($('manual-hint').textContent, /Ctrl\+C|⌘C/);
  await click();
  assert.equal(page.activeElement, canvas);
  ui.state().recordManual = true;
  ui.state().chat = { id: 'chat', revision: 'revision' };
  await keydown('C', { ctrlKey: true });
  assert.equal($('notice').textContent, t('phoneCopied'));
  await frame({ ...key, keyFrame: false });
  await keydown('v', { metaKey: true });
  assert.equal($('notice').textContent, t('phonePasteSent'));
  assert.deepEqual(sent, [
    ['first', calls[0].streamId, { action: 'copy', frame: 1, width: 600, height: 1200 }],
    ['first', calls[0].streamId, { action: 'paste', frame: 2, width: 600, height: 1200 }],
  ]);
  assert.deepEqual(actions, []);
  assert.deepEqual(recordings, []);
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'v', ctrlKey: true });
  page.dispatchEvent(event);
  assert.equal(event.defaultPrevented, false);
  for (const extra of [{ shiftKey: true }, { altKey: true }, { metaKey: true }, { repeat: true },
    { isComposing: true }, { defaultPrevented: true }, { ctrlKey: false }]) {
    await keydown('v', { ctrlKey: true, ...extra });
  }
  await keydown('x', { ctrlKey: true });
  assert.equal(sent.length, 2);
});

test('Clipboard is gated by the current interactive channel, focus, device state and active contacts', async context => {
  const { ui, canvas, page, pointer, frame, render, $ } = nativeDesktop(context);
  const sent = [], pending = Promise.withResolvers();
  ui.api.liveClipboard = async (...args) => { sent.push(args); return pending.promise; };
  const paste = () => canvas.onkeydown({ key: 'v', ctrlKey: true, preventDefault() {} });
  const available = { nativeTouch: true, clipboard: true };
  await frame(available);
  await paste();
  await frame(key);
  await canvas.onpointerdown(pointer);
  await paste();
  await canvas.onpointerup(pointer);
  page.defaultView.dispatchEvent(new Event('blur'));
  await paste();
  page.defaultView.dispatchEvent(new Event('focus'));
  for (const field of ['active', 'busy', 'blockedReason', 'reviewAfterRun']) {
    ui.state()[field] = true;
    await paste();
    ui.state()[field] = undefined;
  }
  await frame({ nativeTouch: false });
  await paste();
  await frame({ nativeTouch: true });
  await paste();
  assert.equal(canvas.tabIndex, -1);
  await frame(available);
  assert.equal(sent.length, 0);
  const first = paste();
  await paste();
  assert.equal(sent.length, 1);
  pending.reject(Error('CLIPBOARD_EMPTY'));
  await first;
  assert.match($('notice').textContent, /CLIPBOARD_EMPTY/);
  assert.equal(ui.state().busy, false);
  ui.selected = 'second';
  render();
  await paste();
  assert.equal(sent.length, 1);
});

test('Direct typing commits each IME result once, preserves bursts and keeps input out of chat recordings', async context => {
  const { ui, $, frame, click, page, calls, actions, recordings } = nativeDesktop(context);
  const sent = [], gate = Promise.withResolvers();
  ui.api.liveKeyboard = async (...args) => { sent.push(args); await gate.promise; };
  ui.api.liveClipboard = async () => assert.fail('unexpected clipboard access');
  await frame({ nativeTouch: true, clipboard: true, keyboard: true });
  await frame(key);
  await click();
  const editor = $('live-keyboard');
  assert.equal(page.activeElement, editor);
  ui.state().recordManual = true;
  ui.state().chat = { id: 'demo' };
  const keydown = (key, props = {}) => editor.onkeydown({ key, preventDefault() {}, ...props });
  keydown('a');
  const first = editor.oninput({ inputType: 'insertText', data: 'a' });
  assert.equal(ui.state().busy, false);
  editor.dispatchEvent(new Event('compositionstart'));
  editor.oninput({ inputType: 'insertCompositionText', isComposing: true, data: 'zhong' });
  keydown('Enter');
  keydown('Backspace', { isComposing: true });
  editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: '中文' }));
  editor.oninput({ inputType: 'insertCompositionText', data: '中文' });
  keydown('Backspace');
  keydown('a', { metaKey: true });
  keydown('Enter');
  keydown('Enter', { repeat: true });
  editor.oninput({ inputType: 'insertFromPaste', data: 'not a keystroke' });
  gate.resolve();
  await first;
  assert.deepEqual(sent, [
    { action: 'type', text: 'a' }, { action: 'type', text: '中文' },
    { action: 'key', key: 'Backspace' }, { action: 'key', key: 'SelectAll' }, { action: 'key', key: 'Enter' },
  ].map(input => ['first', calls[0].streamId, { ...input, frame: 1, width: 600, height: 1200 }]));
  assert.equal(editor.value, '');
  assert.deepEqual(actions, []);
  assert.deepEqual(recordings, []);
});

test('Direct typing cancels composition on disconnection and ignores busy or inactive input', async context => {
  const { ui, $, frame, page, click, render } = nativeDesktop(context);
  const sent = [], editor = $('live-keyboard');
  ui.api.liveKeyboard = async (...args) => sent.push(args);
  ui.api.liveClipboard = async () => {};
  const capable = { nativeTouch: true, clipboard: true, keyboard: true };
  await frame(key);
  await frame({ nativeTouch: true, clipboard: true });
  assert.equal(editor.hidden, true);
  await frame(capable);
  await click();
  editor.dispatchEvent(new Event('compositionstart'));
  ui.selected = 'second';
  render();
  await frame(key);
  await frame(capable);
  editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'wrong phone' }));
  const type = () => editor.oninput({ inputType: 'insertText', data: 'x' });
  ui.state().busy = true;
  await type();
  ui.state().busy = false;
  page.defaultView.dispatchEvent(new Event('blur'));
  await type();
  page.defaultView.dispatchEvent(new Event('focus'));
  await frame({ nativeTouch: false });
  await type();
  assert.deepEqual(sent, []);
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
