import { intentReply } from '../helpers/intent.mjs';
import assert from 'node:assert/strict';
import { chatArguments } from '../helpers/chat-call.mjs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { RunService } from '../../dist/service/runs/service.js';
import { ActionRejected, withDevice } from '../../dist/devices/session.js';

const actor = { subject: 'fixture' };
const png = Buffer.alloc(24);
Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
png.write('IHDR', 12);
png.writeUInt32BE(100, 16);
png.writeUInt32BE(100, 20);

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'omu-run-service-'));
  const previousRoot = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = root;
  const db = new DatabaseSync(join(root, 'api.sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  const data = {
    db,
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const state = {
    app: 'com.example', window: 'main', width: 100, height: 100, rotation: 0,
    controls: [], taps: 0, opens: 0, action: async () => {}, connection: 'usb', alias: 'native-usb',
  };
  const drivers = {
    async discover(platform) {
      state.scans?.push(platform);
      if (platform === 'android') await state.onScan?.();
      return platform === 'android' && !state.offline ? [{
        id: state.alias, hardwareKey: state.hardwareKey ?? 'same-phone', platform,
        available: true, model: 'Fixture Android', connection: state.connection,
      }] : [];
    },
    async status(platform) { return { platform, available: platform === 'android' }; },
    async open(target, dispatch) {
      state.opens++;
      const snapshot = async () => ({
        app: state.app, window: state.window, width: state.width, height: state.height,
        rotation: state.rotation, controls: typeof state.controls === 'function' ? state.controls() : state.controls,
      });
      const device = {
        screen: state.screen,
        snapshot,
        screenshot: async () => state.screenshot ? state.screenshot() : state.image ?? png,
        perform: async (step) => dispatch(step.kind, async () => {
          state.taps++;
          await state.action();
        }),
        back: async () => dispatch('back', async () => {}),
        launch: async (step) => dispatch('launch', async () => {
          state.app = step.app;
          state.onLaunch?.(step.app);
          return step.app;
        }).then(() => state.app),
        foregroundApp: async () => state.app,
        observe: async () => ({ page: 'other' }),
        move: async () => {},
        close: async () => { await state.onClose?.(); },
      };
      return { device, owned: { endpoint: 'http://127.0.0.1:4723', sessionId: randomUUID(), ports: [4724] }, close: device.close };
    },
    async close() {},
  };
  let service;
  const start = async () => {
    service = new RunService({ data, artifactDir: join(root, 'artifacts'), drivers, ...options });
    await service.start();
    return service;
  };
  t.after(async () => {
    await service?.close();
    db.close();
    if (previousRoot === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  await start();
  const [{ id }] = await service.listDevices();
  return {
    get service() { return service; }, id, state, db, drivers,
    async restart() { await service.close(); return start(); },
  };
}

test('anti-idle follows hardware across restarts and releases each connection without opening a run', async t => {
  let targets = ['usb', 'second'];
  const starts = [], stops = [];
  const drivers = {
    discover: async platform => (platform === 'ios' ? ['iphone'] : platform === 'android' ? targets : []).map(id => ({
      platform, id, available: true, model: id, connection: id === 'tcp' ? 'network' : 'usb',
      hardwareKey: id === 'tcp' ? 'usb' : id,
    })),
    status: async platform => ({ platform, available: true }),
    async keepAwake(target, signal, report) {
      starts.push(target.id);
      report('active');
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      stops.push(target.id);
    },
    async close() {},
  };
  const f = await fixture(t, { drivers });
  const devices = await f.service.listDevices();
  const first = devices.find(d => d.name === 'usb').id;
  const second = devices.find(d => d.name === 'second').id;
  const ios = devices.find(d => d.name === 'iphone').id;
  const status = id => f.service.antiIdle.settings(() => true).devices.find(d => d.id === id).status;
  assert.equal(status(ios), 'unsupported');
  assert.throws(() => f.service.antiIdle.set('on', ios), /ANTI_IDLE_UNAVAILABLE/);
  assert.deepEqual(starts, []);
  f.service.antiIdle.set('off', second);
  f.service.antiIdle.set('on');
  await sleep(0);
  assert.deepEqual(starts, ['usb']);
  targets = ['tcp', 'second', 'new'];
  await f.restart();
  assert.equal(status(first), 'active');
  assert.equal(status(second), 'off');
  assert.deepEqual(stops, ['usb']);
  assert.deepEqual(starts.slice(1).sort(), ['new', 'tcp']);
  f.service.antiIdle.set('on', first);
  f.service.antiIdle.set('off');
  await sleep(0);
  assert.equal(status(first), 'active');
  assert.deepEqual(stops, ['usb', 'new']);
  targets = ['second'];
  await f.restart();
  assert.equal(status(first), 'offline');
  assert.deepEqual(stops, ['usb', 'new', 'tcp']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM service_runs').get().n, 0);
});

async function waitForRun(service, id, status, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const run = service.getRun(id);
    if (status ? run.status === status : ['succeeded', 'failed', 'cancelled'].includes(run.status))
      return run;
    await sleep(5);
  }
  assert.fail('Run did not reach expected state: ' + JSON.stringify(service.getRun(id)));
}

async function accept(service, deviceId, kind, input, key = randomUUID(), fields = {}) {
  return service.submit({ deviceId, kind, input, ...fields }, actor, key);
}

function tapInput(state) {
  state.controls = [{ id: 'target', role: 'Button', labels: ['OK'], enabled: true, focused: false,
    editable: false, secret: false, bounds: { x: 20, y: 10, width: 60, height: 25 } }];
  return { step: { action: 'tap', id: 'target' } };
}

test('a final preview crossing the service deadline keeps the committed receipt and one completion event', async t => {
  const { service, state, id } = await fixture(t);
  state.screenshot = async () => {
    // Simulate a driver that cannot stop a read already in progress.
    assert.equal(state.taps, 1);
    await sleep(1100);
    return png;
  };
  const submitted = await accept(service, id, 'step', tapInput(state), randomUUID(), { preview: true, timeoutMs: 1000 });
  const run = await waitForRun(service, submitted.id, undefined, 600);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.captureError, 'OBSERVATION_TIMEOUT');
  assert.equal(run.result.frame, undefined);
  assert.equal(state.taps, 1);
  const events = service.events(run.id).items;
  assert.deepEqual(events.filter(e => e.type === 'step.result').map(e => e.data.status), ['succeeded']);
  assert.ok(events.some(e => e.type === 'run.progress' && e.data.name === 'PREVIEW_CAPTURE_TIMEOUT'));
});

test('advanced manual steps require a full observation and reject stale controls', async t => {
  const { service, state, id } = await fixture(t);
  const run = async (kind, input) => waitForRun(service, (await accept(service, id, kind, input)).id);
  const step = { action: 'drag', fromX: 0.5, fromY: 0.2, toX: 0.5, toY: 0.8 };
  for (const command of [step, { action: 'editMenu', commandName: 'copy' },
    ...['longPress', 'doubleTap', 'placeCursor'].map(action => ({ action, x: 0.5, y: 0.5 }))]) {
    await assert.rejects(accept(service, id, 'step', { step: command }), /OBSERVATION_REQUIRED/);
    await assert.rejects(accept(service, id, 'step', { step: command,
      livePreview: { id: 'test', frame: 1, width: 100, height: 100 } }), /INVALID_STEP/);
  }
  const { result: { observationId } } = await run('capture', {});
  state.controls = [{ id: 'item', role: 'Text', labels: ['new'], enabled: true, focused: false,
    editable: false, secret: false, bounds: { x: 20, y: 10, width: 60, height: 25 } }];
  assert.equal((await run('step', { step, observationId })).reason, 'STALE_OBSERVATION');
  assert.equal(state.taps, 0);
  const fresh = await run('capture', {});
  assert.equal((await run('step', { step, observationId: fresh.result.observationId })).status, 'succeeded');
  assert.equal(state.taps, 1);
});

test('capture and ordinary gestures never dismiss a lock, explicit preparation verifies readiness', async t => {
  const { service, state, id } = await fixture(t);
  const actions = [];
  let power = 'asleep', lock = 'swipe';
  state.screen = {
    getLockState: async () => ({ power, lock }),
    async wakeScreen() { actions.push('wake'); power = 'awake'; },
    async dismissLockScreen() { actions.push('swipe'); lock = 'unlocked'; },
  };
  state.controls = () => lock === 'swipe' ? [{ id: 'keyguard_clock_container', labels: [], role: 'Text',
    bounds: { x: 0, y: 0, width: 60, height: 10 }, enabled: true, editable: false, secret: false }] : [];
  state.app = 'com.android.systemui';
  const run = async (kind, input) => waitForRun(service, (await accept(service, id, kind, input)).id);
  const capture = await run('capture', {});
  assert.equal(capture.result.blockedReason, 'DEVICE_LOCKED');
  assert.deepEqual(capture.result.screenState, { power, lock });
  const gesture = await run('step', { step: { action: 'swipe', fromX: .5, fromY: .9, toX: .5, toY: .2 },
    observationId: capture.result.observationId });
  assert.equal(gesture.reason, 'DEVICE_LOCKED');
  assert.equal(state.taps, 0);
  assert.deepEqual(actions, []);
  const prepare = { step: { action: 'ensureDeviceReady' } };
  await assert.rejects(accept(service, id, 'step', { ...prepare, observationId: capture.result.observationId }), /INVALID_STEP/);
  const prepared = await run('step', prepare);
  assert.equal(prepared.status, 'succeeded');
  assert.deepEqual(actions, ['wake', 'swipe']);
  assert.equal(prepared.artifacts.length, 0);
  lock = 'swipe';
  assert.equal((await run('step', prepare)).status, 'succeeded');
  assert.equal((await run('step', tapInput(state))).status, 'succeeded');
  assert.deepEqual(actions, ['wake', 'swipe', 'swipe']);
  assert.equal(state.taps, 1);
  lock = 'authentication';
  const paused = await run('step', prepare);
  assert.equal(paused.status, 'failed');
  assert.equal(paused.reason, 'DEVICE_AUTH_REQUIRED');
  assert.equal((await run('capture', {})).result.blockedReason, 'DEVICE_AUTH_REQUIRED');
  assert.equal(state.taps, 1);
  assert.equal(actions.length, 3);
});

test('a read-only capture cannot authorize a gesture after waking into the same app', async t => {
  const { service, state, id } = await fixture(t);
  let power = 'asleep';
  state.screen = {
    getLockState: async () => ({ power, lock: 'unlocked' }),
    async wakeScreen() { power = 'awake'; },
  };
  const run = async (kind, input) => waitForRun(service, (await accept(service, id, kind, input)).id);
  const capture = await run('capture', {});
  assert.equal(capture.result.blockedReason, 'DEVICE_LOCKED');
  assert.ok(capture.result.availableSkills.includes('wakeScreen'));
  assert.ok(!capture.result.availableSkills.includes('dismissLockScreen'));
  assert.equal((await run('step', { step: { action: 'ensureDeviceReady' } })).status, 'succeeded');
  const tap = observationId => run('step', { step: { action: 'tap', x: 0.5, y: 0.5 }, observationId });
  assert.equal((await tap(capture.result.observationId)).reason, 'STALE_OBSERVATION');
  assert.equal(state.taps, 0);
  const fresh = await run('capture', {});
  assert.equal((await tap(fresh.result.observationId)).status, 'succeeded');
  assert.equal(state.taps, 1);
});

test('a readable system lock screen is not reported as controllable by diagnostics', async t => {
  const { service, id, state } = await fixture(t);
  state.app = 'com.android.systemui';
  state.controls = [{ id: 'keyguard_clock_container' }];
  const run = await waitForRun(service, (await accept(service, id, 'diagnose', {})).id);
  assert.equal(run.result.controllable, false);
  assert.equal(run.result.probes.at(-1).error, 'DEVICE_LOCKED');
  state.app = 'example.bank';
  state.controls = [{ secret: true }];
  const sensitive = await waitForRun(service, (await accept(service, id, 'diagnose', {})).id);
  assert.equal(sensitive.result.controllable, false);
  assert.equal(sensitive.result.probes.at(-1).error, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.equal(state.taps, 0);
});

test('a passive chat and its continuation never wake or swipe a sleeping phone', async t => {
  const message = '读取当前前台应用，不要操作手机';
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const prompt = JSON.parse(body);
    assert.equal(JSON.parse(prompt.messages.at(-1).content).request, message);
    const reply = intentReply(prompt);
    const call = reply.choices[0].message.tool_calls[0].function;
    call.arguments = JSON.stringify({ ...JSON.parse(call.arguments), mode: 'observe' });
    return Response.json(reply);
  });
  const { service, id, state } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: {
      beginConversation: () => ({ id: randomUUID(), turn: 2 }),
      conversationDialogue: () => [{ user: message, reason: 'DEVICE_LOCKED' }],
      previousCheckpoint: () => ({ request: message }),
    },
  });
  const writes = [];
  state.screen = {
    getLockState: async () => ({ power: 'asleep', lock: 'swipe' }),
    async wakeScreen() { writes.push('wake'); throw Error('unexpected wake'); },
    async dismissLockScreen() { writes.push('swipe'); throw Error('unexpected swipe'); },
  };
  for (const instruction of [message, '继续', '手机已经解锁了。', 'Unlocked!']) {
    const run = await waitForRun(service, (await accept(service, id, 'chat', { message: instruction })).id);
    assert.equal(run.reason, 'DEVICE_LOCKED');
    assert.equal(run.result.modelCalls, 1);
    assert.deepEqual(writes, []);
  }
});

function resumeLocal(request, reason = 'DEVICE_LOCKED') {
  return {
    beginConversation: (_, { input }) => ({ id: input.conversationId, turn: 2 }),
    conversationDialogue: () => [{ user: request, reason }],
    previousCheckpoint: () => ({ request }),
  };
}

for (const profiles of [[], [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }]]) {
  test('resuming a local text handoff suppresses every preview with ' + profiles.length + ' model profiles', async t => {
    const { service, id, state } = await fixture(t, {
      profiles, resources: resumeLocal('把当前输入框的文字填入「example.maps」的「搜索」输入框'),
    });
    let value = '', lock = 'authentication';
    state.screen = { getLockState: async () => ({ power: 'awake', lock }) };
    state.controls = () => [{
      id: 'field', role: 'TextInput', editable: true, enabled: true, secret: false,
      bounds: { x: 0, y: 10, width: 90, height: 40 }, focused: state.app === 'com.example',
      labels: [state.app === 'com.example' ? '正文' : '搜索'], value: state.app === 'com.example' ? '私人内容' : value,
    }];
    state.action = async () => { value = '私人内容'; };
    const resume = async message => {
      const input = { message, conversationId: randomUUID(), record: false };
      const run = await waitForRun(service, (await accept(service, id, 'chat', input, randomUUID(), { preview: true })).id);
      assert.equal(run.result.modelCalls, 0);
      assert.equal(run.artifacts.length, 0);
      assert.equal(run.result.frame, undefined);
      return run;
    };
    assert.equal((await resume('已解锁')).reason, 'DEVICE_AUTH_REQUIRED');
    assert.equal(state.taps, 0);
    lock = 'unlocked';
    const completed = await resume('继续');
    assert.equal(completed.status, 'succeeded', completed.reason);
    assert.equal(state.app, 'example.maps');
    assert.equal(state.taps, 1);
  });
}

test('retired local commands never reach the model, a queued job or the phone', async t => {
  const { service, id, state, db } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: { beginConversation: () => assert.fail('unexpected conversation') },
  });
  for (const message of ['运行脚本「路线」', 'run script Directions', '运行 demo.directions@1',
    'run demo.route@7 {"secret":"private"}', 'run demo.route@7 and check', 'script:' + randomUUID()]) {
    await assert.rejects(accept(service, id, 'chat', { message }), { code: 'UNSUPPORTED_COMMAND' });
  }
  assert.equal(state.opens, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM service_runs').get().n, 0);
});

test('an unlock reply restores the local popup guard only for a host-reported lock', async t => {
  const resources = resumeLocal('关闭弹窗', 'DEVICE_AUTH_REQUIRED');
  const { service, id, state } = await fixture(t, { resources });
  state.screen = { getLockState: async () => ({ power: 'awake', lock: 'unlocked' }) };
  const button = { id: 'close', role: 'Button', labels: ['关闭'], enabled: true, clickable: true,
    secret: false, editable: false, bounds: { x: 10, y: 20, width: 50, height: 30 } };
  state.controls = [{ ...button, id: 'notice', role: 'Dialog', clickable: false, labels: ['提示'] }, button];
  state.action = async () => { state.controls = [{ ...button, id: 'main', labels: ['首页'] }]; };
  const input = { message: '已解锁', conversationId: randomUUID(), record: false };
  const completed = await waitForRun(service, (await accept(service, id, 'chat', input)).id);
  assert.equal(completed.status, 'succeeded', completed.reason);
  assert.equal(completed.result.modelCalls, 0);
  Object.assign(resources, resumeLocal('关闭弹窗', 'SENSITIVE_OR_BLOCKED_SCREEN'));
  await assert.rejects(accept(service, id, 'chat', input), /MODEL_PROFILE_UNAVAILABLE/);
  Object.assign(resources, resumeLocal('帮我看天气'));
  await assert.rejects(accept(service, id, 'chat', input), /MODEL_PROFILE_UNAVAILABLE/);
  assert.equal(state.taps, 1);
});

test('a legacy collection checkpoint needs a model to resume and cannot start automatic navigation', async t => {
  const request = '在地图中搜索书店，告诉我前 2 家的名称';
  const resources = {
    ...resumeLocal(request, 'TIME_BUDGET'),
    previousCheckpoint: () => ({ request, collection: { app: '地图', query: '书店', limit: 2 } }),
  };
  const { service, id, state } = await fixture(t, { resources });
  await assert.rejects(accept(service, id, 'chat', { message: '继续', conversationId: randomUUID() }),
    { code: 'MODEL_PROFILE_UNAVAILABLE' });
  assert.equal(state.opens, 0);
});

test('only a safely checkpointed chat timeout offers automatic continuation', async t => {
  let saved;
  const resources = { beginConversation: () => ({ id: randomUUID(), turn: 1 }) };
  const { service, id, state } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources,
  });
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const reply = intentReply(JSON.parse(body));
    assert.ok(reply, 'expected only intent classification');
    return Response.json(reply);
  });
  // Interrupt the first observation after the checkpoint. No wall-clock
  // races or actual phone commands are needed to exercise terminal results.
  async function interrupt(code, message = 'Read the article title') {
    saved = undefined;
    state.controls = () => {
      if (code === 'CANCELLED') service.cancelRun(saved.run);
      throw Error(code);
    };
    const submitted = await accept(service, id, 'chat', { message, record: false });
    return waitForRun(service, submitted.id);
  }
  const missing = await interrupt('TIME_BUDGET');
  assert.equal(missing.reason, 'TIME_BUDGET');
  assert.equal(saved, undefined);
  assert.equal(missing.result.autoContinuable, undefined);
  resources.checkpoint = (_chat, run, value) => { saved = { run, review: value.review }; };
  const ordinary = await interrupt('TIME_BUDGET');
  assert.equal(ordinary.status, 'failed');
  assert.equal(ordinary.reason, 'TIME_BUDGET');
  assert.equal(ordinary.result.replyRequested, false);
  assert.equal(ordinary.result.autoContinuable, true);
  assert.equal(saved.review, false);

  const local = await interrupt('TIME_BUDGET', '关闭弹窗');
  assert.equal(local.reason, 'TIME_BUDGET');
  assert.equal(saved.review, true);
  assert.equal(local.result.autoContinuable, undefined);
  const destructive = await interrupt('TIME_BUDGET', 'Delete the latest message');
  assert.equal(destructive.reason, 'TIME_BUDGET');
  assert.equal(destructive.result.autoContinuable, undefined);
  const locked = await interrupt('DEVICE_LOCKED');
  assert.equal(locked.result.replyRequested, false);
  assert.equal(locked.result.autoContinuable, undefined);
  const unknown = await interrupt('ACTION_OUTCOME_UNKNOWN');
  assert.equal(unknown.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(unknown.result?.autoContinuable, undefined);
  const cancelled = await interrupt('CANCELLED');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.result?.autoContinuable, undefined);

  state.onClose = () => service.cancelRun(saved.run);
  const late = await interrupt('TIME_BUDGET');
  assert.equal(late.status, 'cancelled');
  assert.equal(late.result.answer, ordinary.result.answer);
  assert.equal(late.result.autoContinuable, undefined);
  state.onClose = () => { throw Error('driver failed to close'); };
  const cleanup = await interrupt('TIME_BUDGET');
  assert.equal(cleanup.reason, 'TIME_BUDGET');
  assert.equal(cleanup.cleanupError, 'DEVICE_SESSION_CLOSE_FAILED');
  assert.equal(cleanup.result.answer, ordinary.result.answer);
  assert.equal(cleanup.result.autoContinuable, undefined);
  assert.equal(state.taps, 0);
});

test('image chat and visual agent tasks require an exact locator profile with image permission on both models', async t => {
  const config = { model: 'unused', baseURL: 'https://example.invalid' };
  const profiles = [
    { id: 'vision', config, allowsImages: true },
    { id: 'text', config, allowsImages: false },
    { id: 'disabled', config, allowsImages: false, locatorProfile: 'vision' },
    { id: 'forbidden', config, allowsImages: true, locatorProfile: 'text' },
    { id: 'missing', config, allowsImages: true, locatorProfile: 'unknown' },
    { id: 'empty', config, allowsImages: true, locatorProfile: '' },
    { id: 'malformed', config, allowsImages: true, locatorProfile: null },
    { id: 'self', config, allowsImages: true, locatorProfile: 'self' },
    { id: 'unsupported', config, allowsImages: true, locatorProfile: 'invalid-format' },
    { id: 'invalid-format', config, allowsImages: true, locatorFormat: 'pixels' },
  ];
  const { service, id, state } = await fixture(t, { profiles });
  for (const [modelProfile, code] of [
    ['disabled', 'MODEL_IMAGES_FORBIDDEN'], ['forbidden', 'MODEL_IMAGES_FORBIDDEN'],
    ['missing', 'MODEL_PROFILE_UNAVAILABLE'], ['empty', 'INVALID_MODEL_PROFILE'],
    ['malformed', 'INVALID_MODEL_PROFILE'], ['self', 'INVALID_MODEL_PROFILE'],
    ['unsupported', 'INVALID_MODEL_PROFILE'],
  ]) {
    await assert.rejects(accept(service, id, 'chat', { message: 'Tap the icon', modelProfile, useImages: true }), { code });
    await assert.rejects(accept(service, id, 'agent', { task: {}, modelProfile, useImages: true }), { code });
  }
  assert.equal(state.opens, 0);
});

for (const [name, locatorFormat, shared] of [
  ['default deepseek-flash', undefined, true],
  ['explicit default JSON', undefined, false],
  ['explicit point-1000', 'point-1000', false],
]) test('chat calls the configured locator only with image permission using ' + name, async t => {
  const requests = [];
  const planner = { id: 'default', allowsImages: true,
    config: { model: 'deepseek-flash', baseURL: 'https://planner.invalid' } };
  const { service, state, id } = await fixture(t, {
    profiles: shared ? [planner] : [
      { ...planner, locatorProfile: 'icons' },
      { id: 'icons', allowsImages: true, locatorFormat, config: { model: 'grounder', baseURL: 'https://locator.invalid' } },
    ],
    resources: { beginConversation: () => ({ id: randomUUID(), turn: 1 }) },
  });
  const profiles = service.capabilities().modelProfiles;
  assert.deepEqual(profiles[0], { id: 'default', allowsImages: true, ...(!shared && { locatorProfile: 'icons' }) });
  state.width = 240;
  state.height = 480;
  state.image = await sharp(Buffer.from(`<svg width="240" height="480">
    <rect width="240" height="480" fill="white"/>
    <circle cx="119" cy="239" r="4" fill="none" stroke="black" stroke-width="1.5"/>
    <path d="M122 242 l4 4" stroke="black" stroke-width="1.5"/>
  </svg>`)).png().toBuffer();
  state.controls = () => [{
    id: 'heading', labels: [state.taps ? 'Results' : 'Feed'], role: 'TextView',
    bounds: { x: 5, y: 10, width: 80, height: 25 }, enabled: true, editable: false, secret: false,
  }];
  const description = 'magnifying glass in the centre';
  let vision = false;
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const classification = intentReply(JSON.parse(body));
    if (classification) return Response.json(classification);
    const request = JSON.parse(body);
    requests.push({ url, ...request });
    if (requests.length > 7) return Response.json({}, { status: 403 });
    if (!request.tools?.length) return Response.json({ choices: [{
      finish_reason: 'stop', message: { role: 'assistant', content: locatorFormat ? '[500,500]' : '{"x":0.5,"y":0.5}' },
    }] });
    const current = request.messages.findLast(m => m.role === 'user' && typeof m.content === 'string');
    const { observationId, controls, screenText } = JSON.parse(current.content);
    const hit = screenText.find(item => item.source === 'located');
    const [name, args] = !vision || state.taps ? ['finish', { evidence: controls[0].ref, message: controls[0].label }]
      : hit ? ['tap', { target: hit.ref }] : ['locate', { description }];
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: observationId, type: 'function', function: { name, arguments: chatArguments(name, observationId, args) },
    }] } }] });
  });
  // The first visual turn starts the local OCR worker on Windows.
  const chat = async message => waitForRun(service,
    (await accept(service, id, 'chat', { message, record: false, useImages: vision })).id, undefined, 3000);
  const textOnly = await chat('Read the heading');
  assert.equal(textOnly.status, 'succeeded', textOnly.reason);
  const details = id => service.events(id).items.filter(e => e.type === 'run.progress' && e.data.phase).map(e => e.data);
  const textPhases = details(textOnly.id);
  assert.deepEqual(textPhases.map(e => e.phase), ['native', 'decision']);
  assert.match(textPhases[1].name, /deepseek-flash.*without a screenshot/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, 'deepseek-flash');
  assert.ok(!requests[0].tools.some(t => t.function.name === 'locate'));
  assert.ok(!requests[0].messages.some(m => Array.isArray(m.content)));
  vision = true;
  const run = await chat('Tap the search button and read the new heading');
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(state.taps, 1);
  assert.equal(run.result.modelCalls, requests.length);
  const phases = details(run.id);
  for (const phase of ['native', 'ocr', 'iconLens', 'location', 'decision'])
    assert.ok(phases.some(e => e.phase === phase && e.status === 'observed' && e.durationMs >= 0), phase);
  assert.match(phases.find(e => e.phase === 'location').name, shared ? /deepseek-flash/ : /grounder/);
  assert.ok(!JSON.stringify(phases).includes(description));
  const located = requests.filter(r => !r.tools?.length);
  assert.equal(located.length, 1);
  assert.equal(located[0].url, shared ? 'https://planner.invalid/chat/completions' : 'https://locator.invalid/chat/completions');
  assert.equal(located[0].model, shared ? 'deepseek-flash' : 'grounder');
  assert.equal(located[0].tools, undefined);
  assert.ok(located[0].messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')));
  const prompt = JSON.stringify(located[0].messages);
  assert.ok(prompt.includes(description));
  assert.ok(!prompt.includes('read the new heading'));
  assert.ok(!located[0].messages.some(m => m.role === 'assistant' || m.role === 'tool'));
  if (locatorFormat) assert.ok(!prompt.includes('candidates'));

  // Retired host-only commands must never send their arguments to a model.
  const before = requests.length;
  for (const useImages of [true, false])
    await assert.rejects(accept(service, id, 'chat', {
      message: '/locate ' + description, useImages,
    }), { code: 'UNSUPPORTED_COMMAND' });
  assert.equal(requests.length, before);
  assert.equal(state.taps, 1);
});

test('a visual agent shares its authorized crop and action name with the locator, keeping the task private', async t => {
  const { service, state, id } = await fixture(t, { profiles: [
    { id: 'main', config: { model: 'planner', baseURL: 'https://planner.invalid' },
      allowsImages: true, locatorProfile: 'icons' },
    { id: 'icons', config: { model: 'grounder', baseURL: 'https://locator.invalid' }, allowsImages: true },
  ] });
  const { step } = tapInput(state);
  state.image = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).png().toBuffer();
  state.action = async () => { state.controls[0].id = 'verified'; };
  const task = {
    schemaVersion: 1, id: 'example', goal: 'Private task text', apps: [state.app],
    actions: [{ name: 'openMenu', app: state.app, step, visual: true }],
    checkpoints: [{ name: 'done', app: state.app, afterAction: 'openMenu', target: { id: 'verified' } }],
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const classification = intentReply(JSON.parse(body));
    if (classification) return Response.json(classification);
    const request = JSON.parse(body);
    requests.push(request);
    if (request.model === 'grounder') return Response.json({ choices: [{
      finish_reason: 'stop', message: { role: 'assistant', content: '{"x":0.3,"y":0.4}' },
    }] });
    const { observationId } = JSON.parse(request.messages.findLast(
      m => m.role === 'user' && typeof m.content === 'string').content);
    const crop = request.messages.findLast(m => Array.isArray(m.content));
    const name = crop ? 'tap_visual' : 'request_view';
    const args = { observationId, action: 'openMenu', ...(crop && JSON.parse(crop.content[0].text).suggestedPoint) };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: name, type: 'function', function: { name, arguments: JSON.stringify(args) },
    }] } }] });
  });
  const run = await waitForRun(service, (await accept(service, id, 'agent', { task, useImages: true })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(state.taps, 1);
  assert.deepEqual(requests.map(r => r.model), ['planner', 'grounder', 'planner']);
  const lookup = requests[1];
  assert.equal(lookup.tools, undefined);
  const prompt = JSON.stringify(lookup.messages);
  assert.match(prompt, /open Menu/);
  assert.doesNotMatch(prompt, /Private task text|verified|com\.example|request_view/);
  const image = lookup.messages.at(-1).content.find(p => p.type === 'image_url');
  const crop = await sharp(Buffer.from(image.image_url.url.split(',')[1], 'base64')).metadata();
  assert.deepEqual([crop.width, crop.height], [60, 25]);
});

for (const check of ['ANDROID_VISUAL_EDITOR_INFO_MISSING', 'ANDROID_VISUAL_SCREENSHOT_BLANK'])
test(`Android chat retries ${check} after tapping and records the failed check once`, async t => {
  const { service, id, state } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: { beginConversation: () => ({ id: randomUUID(), turn: 1 }) },
  });
  let incompleteReads = 0;
  state.controls = () => {
    if (state.taps && incompleteReads < 2) {
      incompleteReads++;
      throw Error('OBSERVATION_INCOMPLETE: ' + check);
    }
    return [{ id: 'heading', labels: [state.taps ? 'Details' : 'Article'], role: 'Text',
      bounds: { x: 10, y: 10, width: 60, height: 20 }, enabled: true, editable: false, secret: false }];
  };
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const classification = intentReply(JSON.parse(body));
    if (classification) return Response.json(classification);
    const { observationId, controls } = JSON.parse(JSON.parse(body).messages.at(-1).content);
    const args = state.taps ? { completion: 'complete', evidence: controls[0].ref, message: 'Details' } : { target: controls[0].ref };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: observationId, type: 'function', function: {
        name: state.taps ? 'finish' : 'tap', arguments: JSON.stringify({ observationId, ...args }),
      },
    }] } }] });
  });
  const submitted = await accept(service, id, 'chat', { message: 'Tap Article and check its title', record: false });
  const run = await waitForRun(service, submitted.id, undefined, 600);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.answer, 'Details');
  assert.equal(state.taps, 1);
  assert.equal(incompleteReads, 2);
  const failures = service.events(run.id).items.filter(event => event.type === 'run.progress' && event.data.name === check);
  assert.deepEqual(failures.map(event => event.data.status), ['OBSERVATION_INCOMPLETE']);
});

for (const lostReceipt of [false, true])
test('Android chat disconnected ' + (lostReceipt ? 'during' : 'after') + ' launch never repeats the action', async t => {
  const { service, state, id, db } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: { beginConversation: () => ({ id: randomUUID(), turn: 1 }), checkpoint() {} },
  });
  const launches = [];
  let failedReads = 0, lateImages = 0;
  state.onLaunch = app => {
    launches.push(app);
    if (lostReceipt) {
      state.offline = true;
      throw Error('transport closed before reply');
    }
  };
  state.controls = () => {
    if (!launches.length) return [];
    state.offline = true;
    failedReads++;
    // No driver code or recognizable disconnect message. Only a fresh
    // discovery can confirm that the USB endpoint disappeared.
    throw Error('could not proxy command to remote server');
  };
  state.screenshot = () => {
    if (state.offline) lateImages++;
    return png;
  };
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    const classification = intentReply(request);
    if (classification) return Response.json(classification);
    const { observationId } = JSON.parse(request.messages.at(-1).content);
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: observationId, type: 'function', function: {
        name: 'launch_app', arguments: chatArguments('launch_app', observationId, { app: 'example.reader' }),
      },
    }] } }] });
  });
  const submitted = await accept(service, id, 'chat', { message: '打开阅读器并查看首页标题', record: false },
    randomUUID(), { preview: true });
  const run = await waitForRun(service, submitted.id, undefined, 600);
  assert.equal(run.status, 'failed');
  assert.equal(run.reason, lostReceipt ? 'ACTION_OUTCOME_UNKNOWN' : 'DEVICE_OFFLINE');
  assert.deepEqual(launches, ['example.reader']);
  assert.equal(service.listPendingActions(id).length, lostReceipt ? 1 : 0);
  assert.equal(run.result.autoContinuable, undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM service_runs').get().n, 1);
  if (lostReceipt) return;
  assert.match(run.result.answer, /断开.*重新连接.*核对/);
  assert.equal(service.getDevice(id).state, 'offline');
  assert.equal(failedReads, 1);
  assert.equal(lateImages, 0);
  assert.equal(run.result.captureError, undefined);
  const events = service.events(run.id).items.filter(event => event.type === 'run.progress');
  assert.deepEqual(events.filter(e => e.data.name === 'DEVICE_CONNECTION').map(e => e.data.status), ['DEVICE_OFFLINE']);
  assert.ok(!events.some(e => e.data.name === 'PREVIEW_CAPTURE_FAILED'));
});

test('a previewed chat can sleep during inference and finish in the same run with only the requested action recorded', async t => {
  const recording = [], actions = [], checkpoints = [], titles = [];
  const { service, id, state } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: {
      beginConversation: () => ({ id: randomUUID(), turn: 1 }),
      recordConversationStep: ({ step }) => recording.push(step.action),
      checkpoint: (_chat, _run, value) => checkpoints.push(value.review),
    },
  });
  let power = 'awake', lock = 'unlocked';
  state.screen = {
    getLockState: async () => ({ power, lock }),
    wakeScreen: async () => { actions.push('wake'); power = 'awake'; },
    dismissLockScreen: async () => { actions.push('dismiss'); lock = 'unlocked'; },
  };
  state.controls = () => {
    // A sleeping device cannot supply a readable page. The normal observation
    // following dispatch must recover before the model can see the result.
    if (power === 'asleep' || lock !== 'unlocked') throw Error('DEVICE_LOCKED');
    return [{
      id: 'heading', labels: [state.taps ? 'Details' : 'Article'], role: 'Text',
      bounds: { x: 10, y: 10, width: 60, height: 20 }, enabled: true, editable: false, secret: false,
    }];
  };
  state.action = async () => actions.push('tap');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const classification = intentReply(JSON.parse(body));
    if (classification) return Response.json(classification);
    const { observationId, controls } = JSON.parse(JSON.parse(body).messages.at(-1).content);
    titles.push(controls[0].label);
    const first = !calls++;
    if (first) { power = 'asleep'; lock = 'swipe'; }
    const args = first ? { target: controls[0].ref } : { completion: 'complete', evidence: controls[0].ref, message: 'Details' };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: observationId, type: 'function', function: {
        name: first ? 'tap' : 'finish', arguments: JSON.stringify({ observationId, ...args }),
      },
    }] } }] });
  });
  const run = await waitForRun(service, (await accept(service, id, 'chat',
    { message: 'Tap Article and check its title' }, randomUUID(), { preview: true })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.replyRequested, false);
  assert.equal(run.result.modelCalls, 3);
  assert.deepEqual(actions, ['tap', 'wake', 'dismiss']);
  assert.deepEqual(titles, ['Article', 'Details']);
  assert.equal(state.taps, 1);
  assert.deepEqual(recording, ['tap', 'check']);
  assert.equal(checkpoints.at(-1), false);
});

test('a chat reuses only a fresh terminal read and still checks the screen after its final PNG', async (t) => {
  const { service, id, state } = await fixture(t, {
    profiles: [{ id: 'mock', config: { model: 'mock', baseURL: 'https://example.invalid' } }],
    resources: { beginConversation: () => ({ id: randomUUID(), turn: 1 }) },
  });
  let reads, moving = false, ask = true;
  state.app = 'com.android.systemui';
  state.controls = () => {
    reads++;
    return [{
      id: state.app === 'com.android.systemui' ? 'keyguard_clock_container' : 'title',
      labels: [moving ? String(reads) : 'Title'], role: 'Text',
      bounds: { x: 0, y: 0, width: 60, height: 10 }, enabled: true, editable: false, secret: false,
    }];
  };
  const model = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const classification = intentReply(JSON.parse(body));
    if (classification) return Response.json(classification);
    const { observationId } = JSON.parse(JSON.parse(body).messages.at(-1).content);
    const reply = ask ? { finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: 'question', type: 'function', function: {
        name: 'stop_task', arguments: JSON.stringify({ observationId, message: 'Which item?' }),
      },
    }] } } : { finish_reason: 'stop', message: { role: 'assistant', content: 'No item selected.' } };
    ask = true;
    return Response.json({ choices: [reply] });
  });
  async function chat() {
    reads = 0;
    const request = await accept(service, id, 'chat', { message: 'Pick an item' }, randomUUID(), { preview: true });
    return waitForRun(service, request.id);
  }
  const locked = await chat();
  assert.equal(locked.reason, 'DEVICE_LOCKED');
  assert.equal(model.mock.callCount(), 1);
  assert.equal(reads, 2);
  assert.equal(locked.artifacts.length, 1);
  assert.ok(locked.result.frame.observationId);
  assert.equal(locked.result.frame.blockedReason, 'DEVICE_LOCKED');

  state.app = 'example.unlocked';
  const question = await chat();
  assert.equal(question.result.replyRequested, false);
  assert.equal(reads, 3); // initial, verified question (also before the PNG), after the PNG
  assert.equal(question.result.frame.app, state.app);
  assert.ok(question.result.frame.observationId);
  assert.notEqual(question.result.frame.observationId, locked.result.frame.observationId);

  moving = true;
  const changed = await chat();
  assert.equal(reads, 3);
  assert.equal(changed.result.frame.stable, false);
  assert.equal(changed.result.frame.observationId, undefined);

  ask = false;
  moving = false;
  const plain = await chat();
  assert.equal(plain.status, 'failed');
  assert.equal(plain.result.modelCalls, 3);
  assert.equal(reads, 4); // ignore ungrounded prose, reobserve and verify the follow-up question

  ask = true;
  let now = 0;
  t.mock.method(performance, 'now', () => now += 501);
  const delayed = await chat();
  assert.equal(delayed.result.replyRequested, false);
  assert.equal(reads, 4); // the verified question is too old to reuse
});

test('capture observations, raw artifacts, idempotency and transport changes share the persistent run engine', async (t) => {
  const { service, id, state } = await fixture(t);
  const capture = await accept(service, id, 'capture', {});
  const screen = await waitForRun(service, capture.id);
  assert.equal(screen.status, 'succeeded');
  assert.equal(screen.result.stable, true);
  const artifact = await service.getArtifact(capture.id, screen.artifacts[0].id);
  assert.equal(artifact.mediaType, 'image/png');
  assert.deepEqual(artifact.data, png);

  const input = { step: { action: 'tap', x: 0.3, y: 0.5 }, observationId: screen.result.observationId };
  const key = randomUUID();
  const accepted = await Promise.all([
    accept(service, id, 'step', input, key),
    accept(service, id, 'step', { ...input, step: { y: 0.5, x: 0.3, action: 'tap' } }, key),
  ]);
  assert.equal(accepted[0].id, accepted[1].id);
  const step = await waitForRun(service, accepted[0].id);
  assert.equal(step.status, 'succeeded');
  assert.equal(state.taps, 1);
  await assert.rejects(accept(service, id, 'step', { ...input, step: { action: 'back' } }, key),
    { code: 'IDEMPOTENCY_CONFLICT' });
  const events = service.events(step.id).items;
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4]);
  assert.deepEqual(events.filter(e => e.type === 'run.status').map(e => e.data.status), ['queued', 'running', 'succeeded']);
  assert.equal(events.at(-2).type, 'step.result');

  state.connection = 'network';
  state.alias = 'tcp-alias';
  const [device] = await service.listDevices(true);
  assert.equal(device.id, id);
  assert.equal(device.connection, 'network');
});

test('ambiguous dispatch gates device writes until a matching, fresh capture is acknowledged', async (t) => {
  const { service, id, state } = await fixture(t);
  const input = tapInput(state);
  state.action = async () => { throw Error('lost receipt'); };
  const first = await accept(service, id, 'step', input);
  assert.equal((await waitForRun(service, first.id)).reason, 'ACTION_OUTCOME_UNKNOWN');
  const [marker] = service.listPendingActions(id);
  assert.equal(marker.runId, first.id);
  await assert.rejects(accept(service, id, 'step', input), { code: 'PENDING_ACTION_REVIEW_REQUIRED' });

  await assert.rejects(service.acknowledgeAction(id, marker.id, {
    observationId: randomUUID(), outcome: 'accepted_current_state',
  }, actor), { code: 'STALE_OBSERVATION' });
  let tick = 0;
  state.controls = () => [{ id: 'timer', role: 'Text', labels: [String(++tick)],
    bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, focused: false, editable: false, secret: false }];
  const moving = await waitForRun(service, (await accept(service, id, 'capture', {})).id);
  assert.ok(moving.result.gestureObservationId);
  assert.deepEqual(service.listPendingActions(id), [marker]);
  await assert.rejects(service.acknowledgeAction(id, marker.id, {
    observationId: moving.result.gestureObservationId, outcome: 'applied',
  }, actor), { code: 'STALE_OBSERVATION' });
  state.controls = [];
  const capture = await accept(service, id, 'capture', {});
  const screen = await waitForRun(service, capture.id);
  const evidence = { observationId: screen.result.observationId, outcome: 'accepted_current_state' };
  state.window = 'changed';
  await assert.rejects(service.acknowledgeAction(id, marker.id, evidence, actor), { code: 'STALE_OBSERVATION' });
  state.window = 'main';
  const acknowledgement = await service.acknowledgeAction(id, marker.id, evidence, actor);
  assert.deepEqual(await service.acknowledgeAction(id, marker.id, evidence, actor), acknowledgement);
  assert.deepEqual(service.listPendingActions(id), []);

  state.action = async () => {};
  const second = await accept(service, id, 'step', tapInput(state));
  assert.equal((await waitForRun(service, second.id)).status, 'succeeded');
  assert.equal(state.taps, 2);
});

test('a definite driver rejection reports the failure without blocking a new run', async (t) => {
  const { service, id, state } = await fixture(t);
  const input = tapInput(state);
  state.action = async () => { throw new ActionRejected('STALE_OBSERVATION'); };
  const rejected = await accept(service, id, 'step', input);
  assert.equal((await waitForRun(service, rejected.id)).reason, 'STALE_OBSERVATION');
  assert.deepEqual(service.listPendingActions(id), []);

  state.action = async () => {};
  const retried = await accept(service, id, 'step', input);
  assert.equal((await waitForRun(service, retried.id)).status, 'succeeded');
});

for (const interrupt of ['cancel', 'timeout']) {
  test(interrupt + ' while scanning cannot revive a queued run', async t => {
    const { service, id, state, db } = await fixture(t);
    const gate = Promise.withResolvers();
    const scanning = Promise.withResolvers();
    state.onScan = () => { scanning.resolve(); return gate.promise; };
    const { id: run } = await accept(service, id, 'step', tapInput(state), randomUUID(), { onBusy: 'queue', startWithinMs: 5000 });
    await scanning.promise;
    if (interrupt === 'cancel') {
      service.cancelRun(run);
      service.cancelRun(run);
    } else db.prepare('UPDATE service_runs SET queueUntil=0 WHERE id=?').run(run);
    gate.resolve();
    await waitForRun(service, run);
    await service.close();
    const cancelled = interrupt === 'cancel';
    assert.equal(service.getRun(run).reason, cancelled ? 'CANCELLED' : 'QUEUE_TIMEOUT');
    assert.deepEqual(service.events(run).items.map(event => event.data.status),
      ['queued', cancelled ? 'cancelled' : 'failed']);
    assert.equal(state.opens, 0);
    assert.equal(state.taps, 0);
  });
}

test('cancellation while waiting on an external device lock prevents driver open', async t => {
  const { service, id, state } = await fixture(t);
  const scanning = Promise.withResolvers();
  state.onScan = () => scanning.resolve();
  await withDevice({ platform: 'android', id: state.alias }, randomUUID(), async () => {
    const { id: run } = await accept(service, id, 'step', tapInput(state), randomUUID(), { onBusy: 'queue', startWithinMs: 5000 });
    await scanning.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.cancelRun(run).status, 'cancelled');
    await service.close();
    assert.deepEqual(service.events(run).items.map(event => event.data.status), ['queued', 'cancelled']);
    assert.equal(state.opens, 0);
  });
});

test('a transport reassigned to another phone while waiting for a lock cannot receive the action', async t => {
  const { service, id, state } = await fixture(t);
  const scanned = Promise.withResolvers();
  state.onScan = () => scanned.resolve();
  const run = await withDevice({ platform: 'android', id: state.alias }, randomUUID(), async () => {
    const accepted = await accept(service, id, 'step', tapInput(state), randomUUID(), { onBusy: 'queue', startWithinMs: 5000 });
    await scanned.promise;
    await new Promise(resolve => setImmediate(resolve));
    state.hardwareKey = 'another-phone';
    await service.listDevices(true);
    return accepted;
  });
  assert.equal((await waitForRun(service, run.id)).reason, 'DEVICE_IDENTITY_CONFLICT');
  assert.equal(state.opens, 0);
  assert.equal(state.taps, 0);
});

test('a cancellation waits for driver acknowledgement and a queued cancellation never dispatches', async (t) => {
  const { service, id, state } = await fixture(t);
  const gate = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  state.action = async () => {
    dispatched.resolve();
    await gate.promise;
  };
  const input = tapInput(state);
  const running = await accept(service, id, 'step', input);
  await dispatched.promise;
  t.after(() => gate.resolve());
  await assert.rejects(accept(service, id, 'step', input), { code: 'DEVICE_BUSY' });
  const queued = await accept(service, id, 'step', input, randomUUID(), { onBusy: 'queue', startWithinMs: 2000 });
  assert.equal(service.cancelRun(queued.id).status, 'cancelled');
  assert.equal(service.cancelRun(running.id).status, 'cancelling');
  await sleep(10);
  assert.equal(service.getRun(running.id).status, 'cancelling');
  gate.resolve();
  assert.equal((await waitForRun(service, running.id)).status, 'cancelled');
  assert.equal(state.taps, 1);
});

test('cancelling an in-flight write preserves a lost receipt and blocks later writes', async t => {
  const { service, id, state } = await fixture(t);
  const dispatched = Promise.withResolvers(), ack = Promise.withResolvers();
  state.action = async () => {
    dispatched.resolve();
    await ack.promise;
    throw Error('TRANSPORT_DISCONNECTED');
  };
  const input = tapInput(state);
  const run = await accept(service, id, 'step', input);
  await dispatched.promise;
  const cancelling = service.cancelRun(run.id);
  ack.resolve();
  assert.equal(cancelling.status, 'cancelling');
  assert.equal((await waitForRun(service, run.id)).reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(state.taps, 1);
  assert.equal(service.listPendingActions(id).length, 1);
  await assert.rejects(accept(service, id, 'step', input), { code: 'PENDING_ACTION_REVIEW_REQUIRED' });
});

test('a queued Android action revalidates its own platform only', async t => {
  const { state, service, id } = await fixture(t);
  state.scans = [];
  const run = await accept(service, id, 'step', tapInput(state), randomUUID(), { onBusy: 'queue', startWithinMs: 3000 });
  assert.equal((await waitForRun(service, run.id)).status, 'succeeded');
  assert.deepEqual(state.scans, ['android']);
});

test('restart interrupts ordinary and expired writes but can claim explicitly queued work in time', async t => {
  const f = await fixture(t);
  await f.service.close();
  const request = { deviceId: f.id, kind: 'step', input: tapInput(f.state) };
  const pending = [null, Date.now() - 1, Date.now() + 30000].map(queueUntil => {
    const id = randomUUID();
    f.db.prepare(`INSERT INTO service_runs(id,owner,deviceId,kind,status,principal,request,job,createdAt,queueUntil)
      VALUES(?,?,?,'step','queued',?,?,'{}',?,?)`).run(id, actor.subject, f.id, JSON.stringify(actor),
      JSON.stringify(queueUntil ? { ...request, onBusy: 'queue', startWithinMs: 30000 } : request),
      new Date(queueUntil ? Date.now() : Date.now() - 86400000).toISOString(), queueUntil);
    return id;
  });
  const service = await f.restart();
  assert.equal((await waitForRun(service, pending[0])).reason, 'RUN_INTERRUPTED');
  assert.equal((await waitForRun(service, pending[1])).reason, 'QUEUE_TIMEOUT');
  assert.equal((await waitForRun(service, pending[2])).status, 'succeeded');
  assert.equal(f.state.taps, 1);
});

test('an evicted receipt cannot be used to dispatch again during retention, including after restart', async t => {
  const f = await fixture(t, { limits: { runHistoryLimit: 1 } });
  const input = tapInput(f.state), key = randomUUID();
  const first = await accept(f.service, f.id, 'step', input, key);
  await waitForRun(f.service, first.id);
  const second = await accept(f.service, f.id, 'step', input);
  await waitForRun(f.service, second.id);
  const expired = f.db.prepare('SELECT runId FROM service_expired_runs WHERE subject=? AND key=?');
  for (let i = 0; i < 80 && !expired.get(actor.subject, key); i++) await sleep(50);
  assert.equal(expired.get(actor.subject, key)?.runId, first.id);
  const service = await f.restart();
  await assert.rejects(accept(service, f.id, 'step', input, key), { status: 409, code: 'IDEMPOTENCY_RESULT_EXPIRED' });
  await assert.rejects(accept(service, f.id, 'step', { step: { action: 'back' } }, key), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(f.state.taps, 2);
  f.db.prepare('UPDATE service_expired_runs SET finishedAt=?').run(new Date(0).toISOString());
  const fresh = await accept(service, f.id, 'step', input, key);
  assert.equal((await waitForRun(service, fresh.id)).status, 'succeeded');
  assert.equal(f.state.taps, 3);
});

test('restart retires obsolete queued and claimed jobs before opening any device', async t => {
  const context = await fixture(t);
  const { id, state, db } = context;
  await context.service.close();
  const ids = [];
  for (const status of ['queued', 'starting', 'running']) {
    const runId = randomUUID();
    ids.push(runId);
    db.prepare(`INSERT INTO service_runs(id,owner,deviceId,kind,status,principal,request,job,createdAt,queueUntil)
      VALUES(?,?,?,'script',?,?,?, '{}', ?, ?)`).run(runId, actor.subject, id, status, JSON.stringify(actor),
      JSON.stringify({ deviceId: id, kind: 'script', input: {} }), new Date().toISOString(), Date.now() + 60000);
  }
  const service = await context.restart();
  for (const runId of ids) {
    const row = db.prepare('SELECT status, reason FROM service_runs WHERE id=?').get(runId);
    assert.equal(row.status, 'failed');
    assert.equal(row.reason, 'UNSUPPORTED_COMMAND');
    assert.throws(() => service.getRun(runId), { code: 'UNKNOWN_RUN' });
  }
  assert.equal(state.opens, 0);
  assert.equal(state.taps, 0);
});

test('legacy review outcomes migrate without repeating a phone action', async t => {
  const context = await fixture(t);
  const { id, state, db } = context;
  const run = await accept(context.service, id, 'step', tapInput(state));
  await waitForRun(context.service, run.id);
  await context.service.close();
  db.prepare("UPDATE service_runs SET status='legacy_review', reason='NO_PROGRESS' WHERE id=?").run(run.id);
  db.prepare("UPDATE service_events SET data=json_set(data,'$.status','legacy_review') WHERE runId=? AND type='run.status' AND json_extract(data,'$.status')='succeeded'").run(run.id);
  const service = await context.restart();
  assert.equal(service.getRun(run.id).status, 'failed');
  assert.equal(service.getRun(run.id).reason, 'NO_PROGRESS');
  assert.equal(service.events(run.id).items.at(-1).data.status, 'failed');
  assert.equal(state.taps, 1);
});

test('restart preserves completed records and fails claimed work without repeating actions', async (t) => {
  const context = await fixture(t);
  const { id, state, db } = context;
  const input = tapInput(state);
  const accepted = await accept(context.service, id, 'step', input);
  assert.equal((await waitForRun(context.service, accepted.id)).status, 'succeeded');
  await context.service.close();
  // Simulate a durable claim surviving abrupt process termination.
  db.prepare("UPDATE service_runs SET status = 'running', finishedAt = NULL WHERE id = ?").run(accepted.id);
  const service = await context.restart();
  assert.equal(service.getRun(accepted.id).reason, 'RUN_INTERRUPTED');
  assert.equal(state.taps, 1);
});

test('disconnection takes precedence over cleanup and diagnosis recovers the exact prior session', async t => {
  const { service, id, state, db, drivers } = await fixture(t);
  const run = async kind => waitForRun(service, (await accept(service, id, kind, {})).id);
  const recovered = [];
  let ready = false;
  drivers.recover = async owned => {
    recovered.push(owned.sessionId);
    if (!ready) throw Error('APPIUM_UNREACHABLE');
  };
  state.onClose = async () => { throw Error('lost close reply'); };
  const capture = await run('capture');
  assert.equal(capture.cleanupError, 'DEVICE_SESSION_CLOSE_FAILED');
  const owner = JSON.parse(db.prepare('SELECT descriptor FROM service_owned_sessions WHERE runId=?').get(capture.id).descriptor);
  assert.equal(service.getDevice(id).state, 'driver_unavailable');
  state.offline = true;
  const [offline] = await service.listDevices(true);
  assert.equal(offline.state, 'offline');
  assert.equal(offline.errorCode, undefined);
  assert.equal((await run('diagnose')).result.controllable, false);
  state.offline = false;
  assert.equal((await service.listDevices(true))[0].errorCode, 'DEVICE_SESSION_CLOSE_FAILED');
  const blocked = await run('diagnose');
  assert.equal(blocked.result.probes.at(-1).error, 'DEVICE_SESSION_CLOSE_FAILED');
  assert.equal(state.opens, 1);
  ready = true;
  state.onClose = undefined;
  assert.equal((await run('diagnose')).result.controllable, true);
  assert.equal(service.getDevice(id).state, 'available');
  assert.equal(state.opens, 2);
  assert.ok(recovered.length >= 3 && recovered.every(session => session === owner.sessionId));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM service_owned_sessions').get().n, 0);
  assert.equal(state.taps, 0);
});

test('Appium cleanup accepts a missing session but never treats generic errors as proof', async t => {
  const { NativeServiceDrivers } = await import('../../dist/service/devices/drivers.js');
  const drivers = new NativeServiceDrivers({ appiumMode: 'managed' });
  const owned = { endpoint: 'http://127.0.0.1:4723', sessionId: 'owned', ports: [8200], managed: false };
  let response = 'unknown error';
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    assert.equal(url, owned.endpoint + '/session/owned');
    assert.equal(method, 'DELETE');
    if (response instanceof Error) throw response;
    return Response.json({ value: { error: response } }, { status: 404 });
  });
  await assert.rejects(drivers.recover(owned), /unknown error/);
  response = 'invalid session id';
  await drivers.recover(owned);
  response = new DOMException('expired', 'TimeoutError');
  await assert.rejects(drivers.recover({ ...owned, managed: true }), /expired/);
  response = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  await assert.rejects(drivers.recover(owned), /fetch failed/);
  await drivers.recover({ ...owned, managed: true });
  await drivers.close();
});

test('external Appium receives separate local forwarding ports and only this service closes its sessions', async (t) => {
  const { createServer } = await import('node:http');
  const { NativeServiceDrivers } = await import('../../dist/service/devices/drivers.js');
  const active = new Map();
  const deleted = [];
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && request.url === '/status') {
      response.end(JSON.stringify({ value: { ready: true, build: { version: '3.9.1' } } }));
    } else if (request.method === 'POST' && request.url === '/session') {
      let data = '';
      for await (const chunk of request) data += chunk;
      const sessionId = randomUUID();
      const caps = JSON.parse(data).capabilities.alwaysMatch;
      active.set(sessionId, caps);
      response.end(JSON.stringify({ value: { sessionId } }));
    } else if (request.method === 'DELETE' && request.url?.startsWith('/session/')) {
      const sessionId = request.url.split('/').at(-1);
      deleted.push(sessionId);
      active.delete(sessionId);
      response.end(JSON.stringify({ value: null }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ value: { error: 'invalid session id' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const drivers = new NativeServiceDrivers({ appiumUrl: 'http://127.0.0.1:' + server.address().port });
  const target = (id) => ({ platform: 'android', id, model: id, available: true });
  const signal = new AbortController().signal;
  const [first, second] = await Promise.all([
    drivers.open(target('one'), (_kind, work) => work(), 'foreground', signal),
    drivers.open(target('two'), (_kind, work) => work(), 'foreground', signal),
  ]);
  const firstPort = active.get(first.owned.sessionId)['appium:systemPort'];
  const secondPort = active.get(second.owned.sessionId)['appium:systemPort'];
  assert.ok(Number.isInteger(firstPort));
  assert.ok(Number.isInteger(secondPort));
  assert.notEqual(firstPort, secondPort);
  await first.close();
  await drivers.recover(second.owned);
  await drivers.close();
  assert.deepEqual(deleted, [first.owned.sessionId, second.owned.sessionId]);
});
