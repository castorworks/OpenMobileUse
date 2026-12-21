import assert from 'node:assert/strict';
import test from 'node:test';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const summary = turn => ({
  id: 'run-' + turn, kind: 'chat', status: 'running', conversationId: 'chat', deviceId: 'phone',
});
const timeout = turn => ({
  ...summary(turn), status: 'needs_review', reason: 'TIME_BUDGET', artifacts: [],
  result: { kind: 'chat', conversationId: 'chat', turn, replyRequested: false, autoContinuable: true },
});

function fixture(t) {
  const calls = [], cancelled = [], events = [];
  const preferences = { language: 'zh-CN', config: () => ({ local: false, model: 'example', useImages: true }) };
  let last;
  const api = {
    async submitRun(body, { idempotencyKey }) {
      calls.push({ body, idempotencyKey });
      return summary(calls.length);
    },
    async cancelRun(id) { cancelled.push(id); },
    async getRun(id) {
      const turn = Number(id.split('-')[1]);
      last = timeout(turn);
      return last;
    },
    async request(path) {
      assert.equal(path, '/api/conversations/chat');
      const turn = last.result.turn;
      return Response.json({ id: 'chat', deviceId: 'phone', lastTurn: turn }, { headers: { etag: '"v' + turn + '"' } });
    },
    async json(path) {
      if (path.includes('/events?')) return { items: [] };
      assert.equal(path, '/api/conversations/chat/turns?limit=50');
      return { items: [{ turn: last.result.turn, runId: last.id, reason: last.reason, status: last.status }] };
    },
  };
  const bench = new Workbench(event => events.push(event), { api, preferences });
  bench.capabilities = { limits: { maximumTimeoutMs: 540000 } };
  t.after(() => bench.shutdown());
  const start = (choice = {}) => bench.start('phone', 'chat', { message: 'Read results', ...choice });
  async function run(choice) {
    const id = await start(choice);
    await bench.watchers.get(id)?.done;
  }
  return { bench, api, preferences, events, calls, cancelled, start, run };
}

test('only two serial automatic continuations use the current language, model options and live ETag', async t => {
  const { bench, api, preferences, calls, events, run } = fixture(t);
  const request = api.request;
  api.request = async path => {
    if (calls.length === 2) preferences.language = 'en';
    return request(path);
  };
  await run({ guideRef: { id: '03c2e720-3911-4773-8448-e937f657af69', version: 2 } });
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(c => c.idempotencyKey)).size, 3);
  for (const [turn, message] of [[1, '继续'], [2, 'Continue']]) {
    assert.deepEqual(calls[turn].body, {
      kind: 'chat', deviceId: 'phone', onBusy: 'reject', preview: true, timeoutMs: 540000,
      input: { message, conversationId: 'chat', conversationETag: '"v' + turn + '"', useImages: true, modelProfile: 'example' },
    });
  }
  assert.deepEqual(events.map(e => [e.record.id, e.record.status, e.continuedBy]), [
    ['run-1', 'running', undefined], ['run-1', 'needs_review', 'run-2'],
    ['run-2', 'running', undefined], ['run-2', 'needs_review', 'run-3'],
    ['run-3', 'running', undefined], ['run-3', 'needs_review', undefined],
  ]);
  assert.equal(bench.watchers.size, 0);
  assert.equal(bench.runs.chatChains.size, 0);
});

test('a manual review, legacy response, cancellation, wrong device or history watcher cannot restart a task', async t => {
  for (const patch of [
    { reason: 'SENSITIVE_OR_BLOCKED_SCREEN' }, { reason: 'DEVICE_LOCKED' }, { status: 'failed', reason: 'RUN_TIMEOUT' },
    { status: 'cancelled' }, { cancelRequestedAt: 'now' }, { cleanupError: 'ACTION_OUTCOME_UNKNOWN' },
    { deviceId: 'other' }, { conversationId: 'other' },
    { result: { ...timeout(1).result, autoContinuable: undefined } },
    { result: { ...timeout(1).result, replyRequested: true } },
  ]) {
    const { api, calls, events, run } = fixture(t);
    api.getRun = async () => ({ ...timeout(1), ...patch });
    await run();
    assert.equal(calls.length, 1, JSON.stringify(patch));
    assert.equal(events.at(-1).record.cleanupError, patch.cleanupError);
  }
  const { bench, api, calls } = fixture(t);
  bench.watch(api, bench.context().signal, summary(1));
  await bench.watchers.get('run-1').done;
  assert.equal(calls.length, 0);
});

test('manual input, another turn or a reconnection during the checkpoint check prevents submission', async t => {
  for (const mode of ['touch', 'stop', 'delete', 'disconnect', 'offline', 'new', 'stale']) {
    const { bench, api, calls, run } = fixture(t);
    const json = api.json;
    api.json = async path => {
      const page = await json(path);
      if (!path.includes('/turns?')) return page;
      if (mode === 'touch') {
        bench.live.touch = () => {};
        bench.liveTouch('phone');
      }
      if (mode === 'stop') void bench.stop('phone', 'run-1');
      if (mode === 'delete') await bench.deleteConversation('phone', 'chat');
      if (mode === 'disconnect') {
        bench.connection('offline');
        bench.connection('online');
      }
      if (mode === 'offline') {
        bench.service.devices = async () => ({ devices: [{ id: 'phone', available: false }] });
        await bench.devices('monitor');
      }
      if (mode === 'new') {
        api.getRun = async () => ({ ...summary(2), status: 'succeeded', artifacts: [] });
        await bench.start('phone', 'chat', { message: 'Another task' });
      }
      if (mode === 'stale') page.items[0].runId = 'another-run';
      return page;
    };
    await run();
    assert.deepEqual(calls.map(c => c.body.input.message), mode === 'new' ? ['Read results', 'Another task'] : ['Read results'], mode);
  }
});

test('a lost automatic submission is never retried or put in the user retry cache', async t => {
  const { bench, api, calls, run, events } = fixture(t);
  const submit = api.submitRun;
  api.submitRun = async (...args) => {
    const accepted = await submit(...args);
    if (calls.length > 1) throw Error('API_TIMEOUT');
    return accepted;
  };
  const json = api.json;
  api.json = async path => path.startsWith('/api/runs?') ? { items: [summary(2)] } : json(path);
  await run();
  await bench.watchers.get('run-2')?.done;
  assert.equal(calls.length, 2);
  assert.equal(bench.runs.pendingSubmissions.size, 0);
  assert.equal(events[1].record.cleanupError, 'AUTO_CONTINUATION_UNCONFIRMED');
  assert.equal(events.at(-1).record.id, 'run-2');
  assert.equal(events.at(-1).record.reason, 'TIME_BUDGET');
  assert.equal(events.at(-1).continuedBy, undefined);
});

test('an interrupted stream can recover the watcher but cannot trigger another message', async t => {
  const { api, calls, run, events } = fixture(t);
  const get = api.getRun;
  let reads = 0;
  api.getRun = id => ++reads === 1 ? summary(1) : get(id);
  api.events = async function* () {};
  await run();
  assert.equal(calls.length, 1);
  assert.equal(events.at(-1).record.reason, 'TIME_BUDGET');
});

test('a stop during the automatic POST cancels the accepted child exactly once', { timeout: 3000 }, async t => {
  const { bench, api, calls, cancelled, start } = fixture(t);
  const submit = api.submitRun;
  const sending = Promise.withResolvers(), response = Promise.withResolvers();
  api.submitRun = async (...args) => {
    const run = await submit(...args);
    if (calls.length > 1) {
      sending.resolve();
      await response.promise;
    }
    return run;
  };
  const id = await start();
  const done = bench.watchers.get(id).done;
  await sending.promise;
  const stopping = bench.stop('phone', id);
  response.resolve();
  await Promise.all([stopping, done]);
  assert.deepEqual(cancelled, ['run-2']);
  assert.equal(calls.length, 2);
});

test('handoff keeps the desktop busy, retains a draft and transfers takeover to the new ID', () => {
  let emit;
  const ui = createSession({ onEvent(callback) { emit = callback; } }, () => ({}));
  ui.selected = 'phone';
  const s = ui.state();
  s.draft = 'unsent';
  let refreshes = 0;
  bindEvents(ui, {
    status: {}, preview: { markFrame() {}, refresh() { refreshes++; } }, render() {}, refreshLibrary() {},
  });
  const run = (id, status, continuedBy) => emit({ type: 'run', device: 'phone', record: { id, mode: 'chat', status }, continuedBy });
  run('run-1', 'running');
  s.takeoverRun = 'run-1';
  s.stopping = true;
  run('run-1', 'needs_review', 'run-2');
  assert.ok(s.active);
  assert.equal(s.takeoverRun, 'run-2');
  run('run-2', 'running');
  assert.equal(refreshes, 0);
  run('run-2', 'cancelled');
  assert.equal(refreshes, 1);
  assert.equal(s.reviewAfterRun, 'manual');
  assert.equal(s.draft, 'unsent');
});

test('cancellation remains available if the service rejected a stop during handoff', async () => {
  let emit;
  const stop = Promise.withResolvers(), buttons = new Map();
  const ui = createSession({ onEvent(callback) { emit = callback; }, stop: () => stop.promise }, id => {
    if (!buttons.has(id)) buttons.set(id, { setAttribute() {} });
    return buttons.get(id);
  });
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', available: true }];
  bindEvents(ui, { status: { message() {} }, preview: {}, render() {}, refreshLibrary() {} });
  const run = (id, status, continuedBy) => emit({ type: 'run', device: 'phone', record: { id, mode: 'chat', status }, continuedBy });
  run('run-1', 'running');
  const pending = ui.$('chat-stop').onclick();
  run('run-1', 'needs_review', 'run-2');
  run('run-2', 'running');
  stop.reject(Error('API_UNREACHABLE'));
  await pending;
  assert.equal(ui.state().active.id, 'run-2');
  assert.equal(ui.$('chat-stop').disabled, false);
});
