import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../../desktop/renderer/state.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { createStatus } from '../../desktop/renderer/components/status.mjs';
import { renderButtons } from '../../desktop/renderer/components/buttons.mjs';
import { createHistory } from '../../desktop/renderer/chat/history.mjs';
import { bindComposer } from '../../desktop/renderer/chat/composer.mjs';
import { translatePage } from '../../desktop/renderer/i18n/index.mjs';
import { canAct, deviceBadge, preparation } from '../../desktop/renderer/devices/access.mjs';
import { createDevices } from '../../desktop/renderer/devices/list.mjs';
import { createPreview } from '../../desktop/renderer/devices/preview.mjs';
import { bindManualControls } from '../../desktop/renderer/devices/manual.mjs';
import { ApiError } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { readConversation } from '../../desktop/main/workbench/history.mjs';
import { formatFrame } from '../../desktop/main/workbench/preview.mjs';

const record = { id: 'run', mode: 'agent', started: '2026-01-01', status: 'running', lastEventId: 2 };

test('sidebar samples reflect lock changes without authorizing gestures or clearing sensitive screens', () => {
  const s = { blockedReason: 'DEVICE_LOCKED', frame: { screenState: { lock: 'swipe', power: 'awake' } } };
  const badge = (lock, power = 'awake') => deviceBadge({ available: true, screenState: { lock, power } }, s);
  assert.deepEqual(badge('swipe'), ['warning', 'Swipe to unlock']);
  assert.deepEqual(badge('authentication'), ['warning', 'Verify on phone']);
  assert.deepEqual(badge('unlocked', 'asleep'), ['warning', 'Screen off']);
  assert.deepEqual(badge('unlocked'), ['ready', 'Ready']);
  assert.equal(s.frame.screenState.lock, 'swipe');
  s.blockedReason = 'SENSITIVE_OR_BLOCKED_SCREEN';
  assert.deepEqual(badge('unlocked'), ['warning', 'View only']);
  assert.equal(preparation(s), undefined);
});

test('scan notices name affected Android devices while another phone is running', async t => {
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  const selected = { id: 'android:12345', model: 'VCE_AL00', platform: 'android', available: true, busy: true };
  const offline = { id: 'android:pixel', model: 'Pixel_7a', platform: 'android', available: false, state: 'offline' };
  const emulator = { ...offline, id: 'android:emulator-5554', model: 'sdk', connection: 'emulator' };
  const unauthorized = { ...offline, id: 'android:67890', model: selected.model, state: 'unauthorized' };
  const other = { ...offline, id: 'harmony:phone', model: 'BRA_AL00', platform: 'harmony' };
  const note = {};
  let devices = [selected, offline, emulator, unauthorized, other];
  const ui = createSession({ async devices() { return { devices }; } }, id => id === 'scan-status' ? note : { dataset: {} });
  ui.selected = selected.id;
  const status = createStatus(ui);
  const list = createDevices(ui, { status, render() {} });
  await list.scan();
  assert.equal(note.textContent, 'Unlock VCE_AL00 · 67890 and allow USB debugging.');
  devices = [selected, offline, emulator, other];
  await list.scan();
  assert.match(note.textContent, /^Pixel_7a, Android emulator went offline\./);
  translatePage('zh-CN', page);
  status.translateStatus();
  assert.match(note.textContent, /^Pixel_7a、Android 模拟器 已离线。/);
  devices = [selected, other];
  await list.scan();
  assert.equal(note.textContent, '');
  assert.equal(ui.selected, selected.id);
});

test('Rescanning after session cleanup refreshes the selected phone once and preserves its conversation', async t => {
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  translatePage('zh-CN', page);
  const phone = { id: 'phone', platform: 'android', available: true, state: 'available' };
  const cleanup = { ...phone, available: false, state: 'driver_unavailable', errorCode: 'DEVICE_SESSION_CLOSE_FAILED' };
  let device = cleanup;
  const nodes = new Map();
  const ui = createSession({
    async devices() { return { devices: [{ ...device }] }; },
    refresh: t.mock.fn(async () => ({ frame: { observationId: 'fresh' }, unconfirmed: [] })),
  }, id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, setAttribute() {} });
    return nodes.get(id);
  });
  ui.model = { connectionStatus: 'online' };
  ui.selected = phone.id;
  const s = ui.state(), status = createStatus(ui), render = status.renderNotice;
  s.diagnostic = { controllable: false };
  s.chat = { id: 'chat', revision: 'etag', turns: [] };
  s.watchError = 'DEVICE_SESSION_CLOSE_FAILED';
  const preview = createPreview(ui, { status, render, renderFrame() {} });
  const list = createDevices(ui, { ...preview, status, render });
  await list.scan();
  assert.deepEqual(deviceBadge(ui.devices[0], s), ['warning', '等待清理会话']);
  assert.match(ui.$('notice').textContent, /自动重试清理.*连接诊断/);
  assert.equal(ui.api.refresh.mock.callCount(), 0);
  device = phone;
  await list.scan();
  await list.scan();
  assert.equal(ui.api.refresh.mock.callCount(), 1);
  assert.equal(s.frame.observationId, 'fresh');
  assert.equal(s.diagnostic.controllable, true);
  assert.equal(s.watchError, undefined);
  assert.equal(s.chat.revision, 'etag');
  assert.equal(ui.$('notice').hidden, true);
});

test('device polling serializes reads, drops stale results and stops while hidden', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = Object.assign(new EventTarget(), { defaultView: new EventTarget(), hidden: false });
  const phone = { id: 'phone', available: true, platform: 'android', state: 'available' };
  const offline = { ...phone, available: false, state: 'offline' };
  const slow = Promise.withResolvers();
  let polls = 0;
  const ui = createSession({
    devices(mode) {
      if (!mode) return Promise.resolve({ devices: [phone], supportsMonitor: true });
      return ++polls === 1 ? slow.promise : Promise.resolve({ devices: [offline] });
    },
  }, () => ({ dataset: {} }));
  ui.model = { connectionStatus: 'online' };
  ui.selected = phone.id;
  ui.devices = [phone];
  ui.state().frame = { observationId: 'old' };
  const render = t.mock.fn();
  const list = createDevices(ui, {
    status: createStatus(ui), render, markFrame(id, value) { ui.state(id).frame = value; },
  });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  list.watch(page);
  await tick(1000);
  await tick(10000);
  assert.equal(polls, 1);
  await list.scan();
  slow.resolve({ devices: [offline] });
  await tick(0);
  assert.equal(ui.devices[0].available, true);
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  await tick(10000);
  assert.equal(polls, 1);
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  await tick(0);
  assert.equal(ui.devices[0].available, false);
  assert.equal(ui.state().frame, null);
  assert.equal(ui.selected, phone.id);
  await tick(1100);
  assert.equal(render.mock.callCount(), 2);
  assert.equal(polls, 3);
  page.defaultView.dispatchEvent(new Event('pagehide'));
  await tick(10000);
  assert.equal(polls, 3);
});

// Use the real event handler and button logic with the expensive painting stubbed out.
function desktop(history, runDetails, action, api = {}) {
  let emit;
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { setAttribute() {}, dataset: {} });
    return elements.get(id);
  };
  const ui = createSession({ onEvent(fn) { emit = fn; }, history, runDetails, action, ...api }, getElementById);
  ui.selected = 'phone';
  ui.devices = [{ id: ui.selected, available: true, platform: 'harmony' }];
  ui.state().draft = 'Test';
  const status = createStatus(ui);
  const render = () => renderButtons(ui);
  const renderFrame = () => { ui.displayedFrame = ui.state().frame; render(); };
  const preview = createPreview(ui, { renderFrame, render, status });
  const { loadTurnDetails } = createHistory(ui, status);
  const refreshLibrary = () => {};
  bindComposer(ui, { history: { refreshLibrary }, busy: preview.busy, showModel: api.showModel });
  const { selectDevice } = createDevices(ui, { render, status, refreshLibrary, refresh() {} });
  bindManualControls(ui, { preview, renderFrame, message: status.message, refreshLibrary });
  bindEvents(ui, { preview, status, render, refreshLibrary, delay() {} });
  return {
    emit, button: getElementById, state: ui.state, render, canAct: () => canAct(ui),
    live(value) { ui.live = value; render(); },
    configure(config) { ui.model = config; render(); },
    setDevice(config) { Object.assign(ui.devices[0], config); render(); },
    select: () => selectDevice(ui.devices[0]),
    show(frame) {
      preview.markFrame(ui.selected, frame);
      clearTimeout(ui.state().expiryTimer);
    },
    switchTo(id) { ui.devices.push({ ...ui.devices[0], id }); ui.selected = id; render(); },
    load: (chat, turn) => loadTurnDetails(ui.selected, chat, turn),
  };
}

test('the phone toolbar issues one fresh system step from live video, without reusing a gesture observation', async () => {
  const calls = [], pending = Promise.withResolvers();
  const ui = desktop(undefined, undefined, async (...args) => {
    calls.push(args);
    await pending.promise;
    return { result: { status: 'succeeded', action: args[1].action } };
  });
  ui.configure({ connectionStatus: 'online' });
  ui.setDevice({ platform: 'android' });
  ui.show({ stable: false, visualFallback: true, controls: [] });
  ui.live({ streaming: true, displayedStream: 'playing' });
  const s = ui.state();
  s.recordManual = true;
  s.chat = { id: 'history', revision: 'etag' };
  ui.render();
  const home = ui.button('quick-home');
  assert.equal(ui.button('back').disabled, true);
  assert.equal(ui.button('quick-back').disabled, false);
  const sent = home.onclick();
  assert.equal(home.disabled, true);
  await ui.button('quick-back').onclick();
  pending.resolve();
  await sent;
  assert.deepEqual(calls, [['phone', { action: 'goHome' }, undefined, 'history', 'etag']]);
  s.recordManual = false;
  for (const [button, action] of [['quick-keyboard', 'dismissKeyboard'], ['quick-recents', 'recentApps'], ['quick-back', 'back']]) {
    await ui.button(button).onclick();
    assert.deepEqual(calls.at(-1), ['phone', { action }, undefined, undefined, undefined]);
  }
  assert.equal(calls.length, 4);
  assert.equal(ui.canAct(), false);
});

test('quick keys recheck reviews, locks, device activity and stream identity on every click', async () => {
  const history = [];
  const ui = desktop(undefined, undefined, async (...args) => {
    history.push(args);
    return { result: { status: 'succeeded', action: 'back' } };
  });
  ui.configure({ connectionStatus: 'online' });
  ui.live({ streaming: true, displayedStream: 'first' });
  const back = ui.button('quick-back');
  for (const [key, value] of Object.entries({
    busy: true, active: {}, pendingActions: [{}], reviewAfterRun: 'review', watchError: 'API_UNREACHABLE',
    blockedReason: 'DEVICE_AUTH_REQUIRED', diagnostic: { controllable: false },
  })) {
    const old = ui.state()[key];
    ui.state()[key] = value;
    await back.onclick();
    ui.render();
    assert.equal(back.disabled, true, key);
    ui.state()[key] = old;
    ui.render();
  }
  ui.live({ streaming: true });
  await back.onclick();
  ui.live({ streaming: true, displayedStream: 'second', touching: true });
  await back.onclick();
  ui.live({ streaming: true, displayedStream: 'second' });
  ui.setDevice({ busy: true });
  await back.onclick();
  ui.setDevice({ busy: false, needsReview: true });
  await back.onclick();
  ui.setDevice({ needsReview: false, screenState: { lock: 'swipe', power: 'awake' } });
  await back.onclick();
  ui.setDevice({ screenState: undefined, platform: 'ios' });
  assert.equal(back.disabled, true);
  await back.onclick();
  ui.setDevice({ available: false });
  assert.equal(ui.button('phone-shortcuts').hidden, true);
  assert.deepEqual(history, []);
});

test('a stale video refresh clears manual targets without reporting a failed device diagnostic', async () => {
  const ui = desktop(undefined, undefined, undefined, {
    async refresh() { throw Error('STALE_OBSERVATION'); },
  });
  ui.setDevice({ platform: 'android' });
  ui.state().chat = { id: 'history', revision: 'etag',
    turns: [{ status: 'failed', reason: 'STALE_OBSERVATION', replyRequested: true }] };
  ui.show({ observationId: 'old', visualFallback: true });
  await ui.button('refresh').onclick();
  assert.equal(ui.state().frame, null);
  assert.equal(ui.state().diagnostic.controllable, true);
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('chat-resume').disabled, false);
});

test('iOS Back ignores unsafe navigation candidates from older services', async () => {
  const actions = [];
  const ui = desktop(undefined, undefined, async (_, action) => {
    actions.push(action);
    return { result: { status: 'succeeded' } };
  });
  ui.setDevice({ platform: 'ios' });
  const role = 'XCUIElementTypeButton';
  const button = label => ({ role, id: label, labels: [label], enabled: true, navigation: true });
  ui.show({ observationId: 'old', controls: [button('Publish')] });
  await ui.button('back').onclick();
  ui.state().hit = 0;
  await ui.button('back').onclick();
  assert.deepEqual(actions, []);
  ui.show({ observationId: 'fresh', controls: [button('Publish'), button('返回')] });
  await ui.button('back').onclick();
  assert.deepEqual(actions, [{ action: 'back', id: '返回', role }]);
});

test('a moving carousel frame enables only manual system Back and only while current', async () => {
  const actions = [];
  const ui = desktop(undefined, undefined, async (...args) => {
    actions.push(args);
    return { result: { status: 'succeeded', action: 'back' } };
  });
  ui.state().chat = { id: 'dialogue', revision: 'etag', turns: [{ status: 'failed' }] };
  const frame = formatFrame('image', {}, {
    stable: false, backObservationId: 'back-only', actionWidth: 360, actionHeight: 640, controls: [],
  });
  const back = ui.button('back');
  for (const extra of [
    { blockedReason: 'DEVICE_LOCKED' },
    { observedAt: new Date(0).toISOString(), observationTtlMs: 1 },
    { backObservationId: undefined, gestureObservationId: 'gesture-only' },
  ]) {
    ui.show({ ...frame, ...extra });
    assert.equal(back.disabled, true);
    await back.onclick();
  }
  ui.show(frame);
  ui.state().point = { x: 0.2, y: 0.3 };
  ui.button('text').value = 'test';
  ui.render();
  assert.equal(ui.canAct(), false);
  assert.equal(back.disabled, false);
  for (const id of ['tap', 'input', 'text', 'select-mode', 'swipe-mode', 'chat-resume', 'review-action'])
    assert.equal(ui.button(id).disabled, true, id);
  ui.button('tap').onclick();
  await ui.button('input').onclick();
  assert.equal(actions.length, 0);
  await back.onclick();
  assert.deepEqual(actions.map(args => args.slice(0, 3)), [['phone', { action: 'back' }, 'back-only']]);
  ui.show(frame);
  ui.emit({ type: 'run', device: 'phone', record });
  assert.equal(ui.state().frame.backObservationId, undefined);
});

test('a focused unnamed editor can be selected for manual input without authorizing a role-only tap', async () => {
  const actions = [];
  const ui = desktop(undefined, undefined, async (...args) => {
    actions.push(args);
    return { result: { status: 'succeeded', action: 'input' } };
  });
  const field = {
    role: 'TextInput', id: '', labels: [], editable: true, focused: true, enabled: true, value: '',
    bounds: { x: 10, y: 10, width: 100, height: 30 },
  };
  const frame = controls => formatFrame('image', {}, {
    controls, actionWidth: 360, actionHeight: 640, stable: true, observationId: 'current',
  });
  assert.ok(!frame([field, { ...field, focused: false }]).controls.some(c => c.focusOnly));
  const page = frame([field]);
  assert.equal(page.controls[0].focusOnly, true);
  ui.show(page);
  ui.button('control').value = '0';
  ui.button('control').onchange();
  assert.equal(ui.button('tap').disabled, true);
  ui.button('tap').onclick();
  ui.button('text').value = '羊肉粉';
  ui.button('text').oninput();
  assert.equal(ui.button('input').disabled, false);
  await ui.button('input').onclick();
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].slice(0, 3), ['phone', { action: 'input', role: 'TextInput', text: '羊肉粉' }, 'current']);
});

test('The composer forwards task text using the default model and still requires the service token', async t => {
  const submitted = [];
  let settings = 0;
  const bench = new Workbench(() => {}, {
    preferences: { config: () => ({ mode: 'local', model: '', useImages: false, needsKey: false }) },
    api: { async submitRun(body) { submitted.push(body); return { id: String(submitted.length) }; } },
  });
  t.after(() => bench.shutdown());
  bench.watch = () => {};
  const ui = desktop(undefined, undefined, undefined, {
    start: (...args) => bench.start(...args), showModel() { settings++; },
  });
  ui.configure(bench.config());
  const commands = ['打开设置', 'Search for cats'];
  for (const command of commands) {
    ui.button('prompt').value = command;
    ui.button('prompt').oninput();
    await ui.button('start').onclick();
  }
  assert.equal(settings, 0);
  assert.deepEqual(submitted.map(run => run.input.message), commands);
  assert.ok(submitted.every(run => run.kind === 'chat' && !run.input.modelProfile));
  ui.configure({ mode: 'custom', needsKey: true });
  ui.button('prompt').value = commands[0];
  ui.button('prompt').oninput();
  await ui.button('start').onclick();
  assert.equal(settings, 1);
  assert.equal(submitted.length, 2);
  assert.equal(ui.state().draft, commands[0]);
});

test('Take over waits for the terminal event and a new capture before manual control', async () => {
  const stopCalls = [], preview = Promise.withResolvers();
  let captures = 0;
  const ui = desktop(undefined, undefined, undefined, {
    async stop(...args) { stopCalls.push(args); },
    async refresh() { captures++; return preview.promise; },
  });
  const chat = { ...record, mode: 'chat', chatId: 'dialogue' };
  const update = info => ui.emit({ type: 'run', device: 'phone', record: { ...chat, ...info } });
  ui.show({ observationId: 'old' });
  update({});
  const takeover = ui.button('chat-takeover');
  assert.equal(takeover.hidden, false);
  await Promise.all([takeover.onclick(), ui.button('chat-stop').onclick()]);
  assert.deepEqual(stopCalls, [['phone', 'run']]);
  assert.equal(takeover.disabled, true);
  update({ status: 'cancelling', lastEventId: 3 });
  assert.equal(captures, 0);
  assert.equal(ui.canAct(), false);
  update({ status: 'cancelled', lastEventId: 4 });
  assert.equal(captures, 1);
  assert.equal(ui.canAct(), false);
  assert.equal(ui.state().frame, null);
  preview.resolve({ frame: { observationId: 'fresh' }, unconfirmed: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.canAct(), true);
  assert.equal(ui.state().frame.observationId, 'fresh');
  assert.equal(takeover.hidden, true);
  assert.equal(ui.button('resume-task').hidden, true); // still awaiting updated conversation history
});

test('Reopened and interrupted chats resume once on the same revision while preserving the draft', async t => {
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  for (const [language, command, status, reason] of [
    ['en', 'Continue', 'cancelled', 'CANCELLED'], ['zh-CN', '继续', 'failed', 'NO_PROGRESS'],
    ['zh-CN', '继续', 'failed', 'RUN_INTERRUPTED'], ['en', 'Continue', 'failed', 'RUN_TIMEOUT'],
  ]) {
    translatePage(language, page);
    const submissions = [];
    const ui = desktop(undefined, undefined, undefined, {
      async start(...args) { submissions.push(args); },
    });
    const s = ui.state();
    s.chat = { id: 'history', revision: 'etag', turns: [{ status, reason }] };
    s.draft = 'Keep this draft';
    ui.show({ observationId: 'locked', blockedReason: 'DEVICE_AUTH_REQUIRED' });
    const resume = ui.button('chat-resume');
    assert.equal(ui.button('resume-task').hidden, false);
    assert.equal(resume.disabled, true);
    await resume.onclick();
    assert.equal(submissions.length, 0);
    ui.show({ observationId: 'fresh' });
    assert.equal(resume.disabled, false);
    await Promise.all([resume.onclick(), resume.onclick()]);
    assert.deepEqual(submissions, [['phone', 'chat', { message: command, chatId: 'history', revision: 'etag' }]]);
    assert.equal(s.draft, 'Keep this draft');
    for (const reason of ['ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED',
      'PENDING_ACTION_REVIEW_REQUIRED', 'RESUME_REVIEW_REQUIRED']) {
      s.chat.turns.push({ status, reason, replyRequested: true });
      ui.render();
      assert.equal(ui.button('resume-task').hidden, true, reason);
      await resume.onclick();
    }
    assert.equal(submissions.length, 1);
  }
});

test('a paused chat can continue without a preview while manual controls still require a current frame', async () => {
  const expired = {
    observationId: 'old', gestureObservationId: 'gesture', backObservationId: 'back',
    observedAt: new Date(0).toISOString(), observationTtlMs: 1000,
  };
  for (const [reason, frame] of [
    ['STALE_OBSERVATION', null],
    ['ACTION_NOT_AUTHORIZED', null], ['FINDINGS_INCOMPLETE', expired], ['TIME_BUDGET', null], ['DECISION_BUDGET', { stable: false }],
    ['FINDING_UNVERIFIED', expired], ['DUPLICATE_FINDING', expired],
    ['MODEL_REPLY_TRUNCATED', { ...expired, observationTtlMs: 0 }],
    ['NO_PROGRESS', { ...expired, observedAt: undefined }], ['RUN_TIMEOUT', null], ['NAVIGATION_LOOP', expired],
  ]) {
    const calls = [];
    const ui = desktop(undefined, undefined, async () => { calls.push('manual'); }, {
      async refresh() { calls.push('refresh'); }, async start(...args) { calls.push(args); },
    });
    const s = ui.state();
    const status = 'failed';
    s.chat = { id: 'saved', revision: 'current', turns: [{ reason, status, replyRequested: true }] };
    ui.show(frame);
    s.point = { x: 0.5, y: 0.5 };
    ui.button('text').value = 'test';
    ui.render();
    const resume = ui.button('chat-resume');
    assert.equal(resume.disabled, false, reason);
    assert.match(ui.button('resume-hint').textContent, /check the current phone screen|自动核对/);
    assert.equal(ui.canAct(), false);
    for (const id of ['tap', 'back', 'input', 'swipe-mode', 'review-action'])
      assert.equal(ui.button(id).disabled, true, id);
    await ui.button('tap').onclick();
    await ui.button('input').onclick();
    await ui.button('back').onclick();
    await Promise.all([resume.onclick(), resume.onclick()]);
    assert.deepEqual(calls, [['phone', 'chat', { message: 'Continue', chatId: 'saved', revision: 'current' }]]);
    assert.equal(s.draft, 'Test');
  }
});

test('a legacy Home failure can resume on a moving preview without enabling manual gestures', async () => {
  const calls = [];
  const ui = desktop(undefined, undefined, undefined, { async start(...args) { calls.push(args); } });
  const s = ui.state();
  const chat = user => readConversation({
    request: async () => Response.json({ id: 'saved', deviceId: 'phone', lastTurn: 1 }, { headers: { ETag: 'current' } }),
    json: async () => ({ items: [{ user, status: 'failed', reason: 'MODEL_STOPPED', turn: 1 }] }),
  }, undefined, 'phone', 'saved');
  s.chat = await chat('关闭微信');
  ui.show({ stable: false, visualFallback: true });
  ui.render();
  const resume = ui.button('chat-resume');
  assert.equal(resume.disabled, false);
  assert.equal(ui.button('tap').disabled, true);
  assert.equal(ui.button('back').disabled, true);
  s.pendingActions = [{ id: 'pending', action: 'tap' }];
  await resume.onclick();
  assert.deepEqual(calls, []);
  s.pendingActions = [];
  s.chat = await chat('打开视频号');
  ui.render();
  assert.equal(resume.disabled, true);
  s.chat = await chat('返回桌面');
  ui.render();
  await resume.onclick();
  assert.deepEqual(calls, [['phone', 'chat', { message: 'Continue', chatId: 'saved', revision: 'current' }]]);
});

test('continuing a collection checks pending actions, connection, authentication and the latest turn again on click', async () => {
  const calls = [];
  const ui = desktop(undefined, undefined, undefined, { async start(...args) { calls.push(args); } });
  const s = ui.state();
  const last = { status: 'failed', reason: 'FINDINGS_INCOMPLETE', replyRequested: true };
  s.chat = { id: 'saved', revision: 'etag', turns: [last] };
  const resume = ui.button('chat-resume');
  const blocked = async () => {
    ui.render();
    assert.equal(resume.disabled, true);
    await resume.onclick();
    assert.equal(calls.length, 0);
  };
  for (const blockedReason of ['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN']) {
    ui.show({ observationId: 'old', blockedReason });
    await blocked();
  }
  ui.show({ observationId: 'fresh' });
  ui.show(null);
  assert.equal(resume.disabled, false);
  s.pendingActions = [{ id: 'pending', action: 'tap' }];
  await resume.onclick(); // The state changed after the last render.
  await blocked();
  s.pendingActions = [];
  for (const prop of ['watchError', 'reviewAfterRun', 'busy', 'loadingChat', 'lastChatRun', 'active']) {
    s[prop] = true;
    await blocked();
    s[prop] = false;
  }
  for (const connectionStatus of ['offline', 'connecting']) {
    ui.configure({ connectionStatus });
    await blocked();
  }
  ui.configure({ connectionStatus: 'connected' });
  ui.setDevice({ available: false });
  await blocked();
  ui.setDevice({ available: true, needsReview: true });
  await blocked();
  ui.setDevice({ needsReview: false });
  for (const reason of ['INVALID_ACTION_INTENT', 'RESUME_REVIEW_REQUIRED', 'ACTION_OUTCOME_UNKNOWN', 'INPUT_NOT_VERIFIED',
    'SWITCH_STATE_UNVERIFIED', 'SENSITIVE_OR_BLOCKED_SCREEN', 'TASK_INCOMPLETE', undefined]) {
    s.chat.turns.push({ ...last, reason });
    await blocked();
    s.chat.turns.pop();
  }
  ui.render();
  assert.equal(resume.disabled, false);
});

test('An unknown outcome requires a displayed stable frame and an explicit decision for each action', async () => {
  const pending = { id: 'first', action: 'tap', dispatchedAt: '2026-01-01T00:00:00Z' };
  const capture = { frame: { gestureObservationId: 'moving' }, unconfirmed: [pending] };
  const approvals = [];
  const ui = desktop(undefined, undefined, undefined, {
    async refresh() { return capture; },
    async acknowledgeAction(...args) {
      approvals.push(args);
      if (approvals.length === 1) throw Error('STALE_OBSERVATION');
      capture.unconfirmed = [];
    },
  });
  ui.emit({ type: 'run', device: 'phone', record: { ...record, status: 'failed', reason: 'ACTION_OUTCOME_UNKNOWN' } });
  await new Promise(resolve => setImmediate(resolve));
  const review = ui.button('review-action');
  assert.equal(review.hidden, false);
  assert.equal(review.disabled, true);
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('start').disabled, true);
  capture.frame = { observationId: 'first-frame' };
  await ui.button('refresh').onclick();
  assert.equal(review.disabled, false);
  assert.deepEqual(approvals, []);
  await review.onclick();
  assert.equal(review.disabled, true);
  assert.equal(ui.state().frame, null);
  capture.frame = { observationId: 'second-frame' };
  await ui.button('refresh').onclick();
  assert.equal(approvals.length, 1);
  await Promise.all([review.onclick(), review.onclick()]);
  assert.deepEqual(approvals, [['phone', 'first', 'first-frame'], ['phone', 'first', 'second-frame']]);
  assert.equal(review.hidden, true);
  assert.equal(ui.canAct(), true);
});

test('A delayed history response cannot undo a terminal event or remove the agent result', async () => {
  const delayed = Promise.withResolvers();
  const ui = desktop(() => delayed.promise);
  const selecting = ui.select();
  ui.emit({ type: 'run', device: 'phone', record });
  ui.emit({ type: 'run', device: 'phone', record: { ...record, lastEventId: 1, status: 'queued' } });
  assert.equal(ui.state().active.status, 'running');
  ui.emit({ type: 'run', device: 'phone', record: { ...record, status: 'succeeded', lastEventId: 3 } });
  delayed.resolve({ current: record, history: [] });
  await selecting;
  ui.emit({ type: 'run', device: 'phone', record });
  assert.equal(ui.state().active, null);
  assert.equal(ui.state().current.status, 'succeeded');
  assert.equal(ui.state().history[0].status, 'succeeded');
  assert.equal(ui.button('refresh').disabled, false);
  assert.equal(ui.button('start').disabled, false);
});

test('Expanding old turns coalesces requests, keeps outcomes and survives cleanup', async () => {
  const pending = Promise.withResolvers();
  let requests = 0;
  const ui = desktop(undefined, (id, runId) => {
    requests++;
    assert.equal(id, 'phone');
    assert.equal(runId, 'old');
    return pending.promise;
  });
  const turn = { runId: 'old', status: 'failed', reason: 'NO_PROGRESS' };
  const chat = { turns: [turn] };
  const first = ui.load(chat, turn);
  await ui.load(chat, turn);
  pending.resolve({ events: [], historyError: 'RUN_DETAILS_EXPIRED' });
  await first;
  await ui.load(chat, turn);
  assert.equal(requests, 1);
  assert.equal(turn.historyError, 'RUN_DETAILS_EXPIRED');
  assert.equal(turn.reason, 'NO_PROGRESS');
  assert.equal(turn.status, 'failed');
});

test('An unrecoverable watcher failure leaves no phantom run, even during history load', async t => {
  const delayed = Promise.withResolvers();
  const ui = desktop(() => delayed.promise);
  const selecting = ui.select();
  const api = { async json() { throw new ApiError('FORBIDDEN', 403); } };
  const bench = new Workbench(ui.emit, { api });
  t.after(() => bench.shutdown());
  bench.watch(api, bench.context().signal, { ...record, kind: 'agent', deviceId: 'phone' });
  await bench.watchers.get(record.id).done;
  delayed.resolve({ current: record, history: [] });
  await selecting;
  assert.equal(bench.watchers.size, 0);
  assert.equal(ui.state().watchError, 'FORBIDDEN');
  assert.equal(ui.state().active, null);
  assert.equal(ui.state().current.status, 'disconnected');
  assert.equal(ui.button('refresh').disabled, false);
  ui.emit({ type: 'run', device: 'phone', record });
  assert.equal(ui.state().watchError, undefined);
  assert.equal(ui.state().active.id, record.id);
});

test('Locked and protected screens remain readable while writes are disabled until the next fresh capture', () => {
  const ui = desktop();
  const frame = { observationId: 'valid', observedAt: new Date().toISOString(), observationTtlMs: 60_000 };
  for (const blockedReason of ['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN']) {
    ui.show({ ...frame, blockedReason });
    assert.equal(ui.state().diagnostic.controllable, false);
    assert.equal(ui.canAct(), false);
    assert.equal(ui.button('start').disabled, true);
    assert.equal(ui.button('prepare-device').hidden, true);
    assert.equal(ui.button('back').disabled, true);
    assert.equal(ui.button('refresh').disabled, false);
    assert.equal(ui.button('diagnose').disabled, false);
    ui.show(frame);
    assert.equal(ui.canAct(), true);
    assert.equal(ui.button('start').disabled, false);
  }
  ui.show({ ...frame, observedAt: '2020-01-01T00:00:00Z' });
  assert.equal(ui.canAct(), false);
  ui.show(frame);
  ui.emit({ type: 'run', device: 'phone', record: { ...record, status: 'failed', reason: 'DEVICE_LOCKED' } });
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('refresh').disabled, false);
});

test('Only a confirmed swipe lock or sleeping unlocked screen enables preparation and chat', async () => {
  const ready = { observationId: 'new', screenState: { power: 'awake', lock: 'unlocked' } };
  const actions = [];
  const ui = desktop(undefined, undefined, async (...args) => {
    actions.push(args);
    return { frame: ready, result: { action: 'ensureDeviceReady', status: 'succeeded' } };
  });
  const prepare = ui.button('prepare-device');
  const locked = { observationId: 'old', blockedReason: 'DEVICE_LOCKED', screenState: { power: 'asleep', lock: 'swipe' } };
  ui.state().recordManual = true;
  ui.state().chat = { id: 'conversation', revision: '1' };
  ui.show(locked);
  assert.equal(actions.length, 0);
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('start').disabled, false);
  assert.equal(ui.button('swipe-mode').disabled, true);
  assert.equal(ui.button('manual-record').disabled, true);
  assert.equal(prepare.hidden, false);
  assert.equal(prepare.disabled, false);
  assert.equal(prepare.textContent, 'Wake and swipe up');
  ui.show({ ...locked, availableSkills: ['ensureDeviceReady', 'wakeScreen'] });
  assert.equal(prepare.hidden, true);
  assert.equal(ui.button('start').disabled, true);
  ui.show({ ...locked, availableSkills: ['ensureDeviceReady', 'wakeScreen', 'dismissLockScreen'] });
  assert.equal(prepare.disabled, false);
  await Promise.all([prepare.onclick(), prepare.onclick()]);
  assert.equal(actions.length, 1);
  assert.equal(actions[0][0], 'phone');
  assert.equal(actions[0][1].action, 'ensureDeviceReady');
  assert.ok(actions[0].slice(2).every(value => value === undefined));
  assert.equal(ui.state().frame, ready);
  assert.equal(ui.canAct(), true);
  assert.equal(prepare.hidden, true);

  for (const lock of ['swipe', 'unlocked', 'authentication', 'unknown']) {
    ui.show({ ...locked, screenState: { power: 'asleep', lock } });
    const blocked = lock === 'authentication' || lock === 'unknown';
    assert.equal(ui.button('start').disabled, blocked);
    assert.equal(prepare.hidden, blocked);
    assert.equal(ui.canAct(), false);
  }
  assert.equal(actions.length, 1);
});

test('A legacy capture with native lock markers stays read-only even with a stable token', async t => {
  const api = { request: async () => new Response('image', { headers: { 'Content-Type': 'image/png' } }) };
  const bench = new Workbench(() => {}, { api });
  t.after(() => bench.shutdown());
  const frame = await bench.frame(api, bench.context().signal, record,
    { id: 'screen', mediaType: 'image/png' }, {
      stable: true, app: 'com.ohos.sceneboard', observationId: 'stable',
      controls: [{ id: 'ScreenLockRootComponent', role: 'Text', labels: [], bounds: { width: 0, height: 0 } }],
    });
  assert.equal(frame.blockedReason, 'DEVICE_LOCKED');
  assert.equal(frame.observationId, 'stable');
});

test('Preparation sends only an unrecorded step and preserves a verification challenge in the preview', async t => {
  const sent = [];
  const api = {
    async submitRun(body) { sent.push(body); return { id: 'prepare' }; },
    async waitRun() {
      return {
        id: 'prepare', status: 'failed', reason: 'DEVICE_AUTH_REQUIRED',
        artifacts: [{ id: 'preview', mediaType: 'image/png', kind: 'screenshot' }],
        result: { action: 'ensureDeviceReady', frame: {
          stable: true, observationId: 'new', screenState: { power: 'awake', lock: 'authentication' },
        } },
      };
    },
    request: async () => new Response('image', { headers: { 'Content-Type': 'image/png' } }),
  };
  const bench = new Workbench(() => {}, { api });
  t.after(() => bench.shutdown());
  const step = { action: 'ensureDeviceReady' };
  const receipt = await bench.action('phone', step, 'old', 'conversation', 'version');
  assert.deepEqual(sent, [{ deviceId: 'phone', kind: 'step', preview: true, input: { step } }]);
  assert.equal(receipt.result.status, 'failed');
  assert.equal(receipt.frame.blockedReason, 'DEVICE_AUTH_REQUIRED');
  assert.equal(receipt.frame.observationId, 'new');
});

const locked = { blockedReason: 'DEVICE_LOCKED', screenState: { power: 'awake', lock: 'swipe' } };
const unlocked = { screenState: { power: 'awake', lock: 'unlocked' }, stable: true, observationId: 'new' };

test('ordinary lock pauses can continue on the same chat without a separate unlock action', async t => {
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  const skills = ['ensureDeviceReady', 'wakeScreen', 'dismissLockScreen'];
  for (const [platform, power, lock, reason] of [
    ['harmony', 'awake', 'swipe', 'DEVICE_LOCKED'],
    ['android', 'asleep', 'swipe', 'DEVICE_LOCKED'],
    ['android', 'asleep', 'unlocked', 'DEVICE_LOCKED'],
    ['harmony', 'awake', 'swipe', 'FINDINGS_INCOMPLETE'],
  ]) {
    const zh = platform === 'harmony';
    translatePage(zh ? 'zh-CN' : 'en', page);
    const sent = [];
    const ui = desktop(undefined, undefined, async () => { sent.push('manual'); }, {
      async refresh() { sent.push('refresh'); },
      async acknowledgeAction() { sent.push('ack'); },
      async start(...args) { sent.push(args); },
    });
    ui.setDevice({ platform });
    const s = ui.state();
    s.chat = { id: 'saved', revision: 'etag', turns: [{ status: 'failed', reason, replyRequested: true }] };
    ui.show({ ...locked, screenState: { power, lock }, availableSkills: skills,
      observationId: 'expired', observationTtlMs: 1, observedAt: new Date(0).toISOString() });
    assert.deepEqual(sent, []);
    const resume = ui.button('chat-resume');
    assert.equal(resume.disabled, false);
    assert.match(ui.button('resume-hint').textContent, zh ? /按需尝试/ : /try to wake/);
    assert.equal(ui.button('review-action').hidden, true);
    assert.equal(ui.canAct(), false);
    await Promise.all([resume.onclick(), resume.onclick()]);
    assert.deepEqual(sent, [['phone', 'chat', { message: zh ? '继续' : 'Continue', chatId: 'saved', revision: 'etag' }]]);
    assert.equal(s.draft, 'Test');
  }
});

test('a swipe indication cannot override verification, missing capability or pending action review', async () => {
  const sent = [];
  const ui = desktop(undefined, undefined, async () => { sent.push('manual'); }, {
    async start() { sent.push('resume'); }, async acknowledgeAction() { sent.push('ack'); },
  });
  const s = ui.state();
  const last = { status: 'failed', reason: 'DEVICE_LOCKED', replyRequested: true };
  s.chat = { id: 'saved', revision: 'v', turns: [last] };
  const resume = ui.button('chat-resume');
  for (const frame of [
    { blockedReason: 'DEVICE_LOCKED' }, { ...locked, availableSkills: ['ensureDeviceReady'] },
    { ...locked, screenState: { power: 'asleep', lock: 'unknown' } },
    { ...locked, screenState: { power: 'awake', lock: 'authentication' } },
    { ...locked, blockedReason: 'DEVICE_AUTH_REQUIRED' },
    { ...locked, blockedReason: 'SENSITIVE_OR_BLOCKED_SCREEN' },
  ]) {
    ui.show(frame);
    assert.equal(resume.disabled, true);
    await resume.onclick();
  }
  ui.show(locked);
  assert.equal(resume.disabled, false);
  s.pendingActions = [{ id: 'p', action: 'input' }];
  await resume.onclick();
  s.pendingActions = [];
  ui.setDevice({ needsReview: true });
  await resume.onclick();
  ui.setDevice({ needsReview: false });
  for (const reason of ['DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN', 'RESUME_REVIEW_REQUIRED',
    'ACTION_OUTCOME_UNKNOWN', 'TASK_INCOMPLETE']) {
    last.reason = reason;
    ui.render();
    assert.equal(resume.disabled, true);
    await resume.onclick();
  }
  assert.deepEqual(sent, []);
});

test('a failed preparation never reports success or asks to accept an unconfirmed action', async () => {
  for (const [status, frame] of [['failed', unlocked], ['cancelled', unlocked],
    ['failed', locked], ['succeeded', locked]]) {
    const sent = [];
    const ui = desktop(undefined, undefined, async (_, step) => {
      sent.push(step);
      return { frame, result: { status, action: 'ensureDeviceReady',
        ...(status === 'failed' && { reason: 'DEVICE_LOCKED' }) } };
    });
    ui.show(locked);
    await ui.button('prepare-device').onclick();
    assert.deepEqual(sent, [{ action: 'ensureDeviceReady' }]);
    assert.equal(ui.button('notice').dataset.tone, 'warning');
    assert.match(ui.button('notice').textContent, /could not verify|尚未确认/);
    assert.equal(ui.button('review-action').hidden, true);
  }
});

test('a changing lock screen offers preparation without asking for another refresh', async () => {
  let captures = 0;
  const ui = desktop(undefined, undefined, undefined, {
    async refresh() {
      captures++;
      return { frame: { ...locked, controlsChangedDuringCapture: true }, unconfirmed: [] };
    },
  });
  ui.state().chat = { id: 'chat', revision: 'etag',
    turns: [{ status: 'failed', reason: 'DEVICE_LOCKED', replyRequested: true }] };
  await ui.button('refresh').onclick();
  assert.equal(captures, 1);
  assert.equal(ui.button('notice').hidden, true);
  assert.equal(ui.button('chat-resume').disabled, false);
  assert.equal(ui.canAct(), false);
});

function prepareFixture(t, preview, { capture = unlocked, reason, failDownload = false } = {}) {
  const sent = [];
  const bench = new Workbench(() => {}, { api: {
    async submitRun(body) { sent.push(body); return { id: body.kind }; },
    async waitRun(id) {
      return {
        id, status: reason ? 'failed' : 'succeeded', reason,
        artifacts: [{ id: 'screen', kind: 'screenshot', mediaType: 'image/png' }],
        result: id === 'step' ? { action: 'ensureDeviceReady', ...preview } : { kind: 'capture', ...capture },
      };
    },
    async request(path) {
      if (failDownload && path.includes('/step/')) throw Error('SCREENSHOT_UNAVAILABLE');
      return new Response('image', { headers: { 'Content-Type': 'image/png' } });
    },
  } });
  t.after(() => bench.shutdown());
  const ui = desktop(undefined, undefined, (...args) => bench.action(...args));
  ui.show(locked);
  return { sent, ui, prepare: () => ui.button('prepare-device').onclick() };
}

test('Successful preparation retries a failed or tokenless preview with one plain capture on the original phone', async t => {
  for (const preview of [{ captureError: 'SCREENSHOT_UNAVAILABLE' }, { frame: unlocked },
    { frame: { ...unlocked, stable: false } }, { frame: { stable: false } }, {}]) {
    const { sent, ui, prepare } = prepareFixture(t, preview, { failDownload: preview.frame === unlocked });
    const pending = prepare();
    ui.switchTo('second-phone');
    ui.show({ ...locked, blockedReason: 'DEVICE_AUTH_REQUIRED' });
    await pending;
    assert.deepEqual(sent, [
      { deviceId: 'phone', kind: 'step', preview: true, input: { step: { action: 'ensureDeviceReady' } } },
      { deviceId: 'phone', kind: 'capture', input: {} },
    ]);
    assert.equal(ui.state('phone').blockedReason, undefined);
    assert.equal(ui.state('phone').frame.observationId, 'new');
    assert.equal(ui.state().blockedReason, 'DEVICE_AUTH_REQUIRED');
    assert.equal(ui.button('start').disabled, true);
  }
});

test('A second unstable preview prompts for a refresh and never repeats the gesture', async t => {
  const unstable = { stable: false, screenState: unlocked.screenState };
  const { sent, ui, prepare } = prepareFixture(t, { frame: unstable }, { capture: unstable });
  await prepare();
  assert.deepEqual(sent.map(run => run.kind), ['step', 'capture']);
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('refresh').disabled, false);
  assert.match(ui.button('notice').textContent, /Refresh the screen/);
});

test('Successful preparation preserves protected screens, legacy lock flags and usable gesture previews', async t => {
  for (const blockedReason of ['DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN', 'DEVICE_LOCKED']) {
    const { sent, ui, prepare } = prepareFixture(t, { frame: { blockedReason } });
    await prepare();
    assert.equal(sent.length, 1);
    assert.equal(ui.state().blockedReason, blockedReason);
    assert.equal(ui.button('prepare-device').hidden, true);
    assert.equal(ui.button('start').disabled, true);
  }
  const { sent, ui, prepare } = prepareFixture(t, { frame: { stable: false, gestureObservationId: 'gesture' } });
  await prepare();
  assert.equal(sent.length, 1);
  assert.equal(ui.canAct(), true);
});

test('A preparation awaiting review never captures again or acknowledges pending actions', async t => {
  for (const reason of ['PENDING_ACTION_REVIEW_REQUIRED', 'ACTION_OUTCOME_UNKNOWN', 'DEVICE_AUTH_REQUIRED']) {
    const { sent, ui, prepare } = prepareFixture(t, {}, { reason });
    await prepare();
    assert.equal(sent.length, 1);
    assert.equal(ui.canAct(), false);
    assert.equal(ui.button('start').disabled, true);
    assert.equal(ui.button('refresh').disabled, false);
    assert.match(ui.button('notice').textContent, new RegExp(reason));
  }
});
