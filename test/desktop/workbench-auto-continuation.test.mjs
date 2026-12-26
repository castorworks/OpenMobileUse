import assert from 'node:assert/strict';
import test from 'node:test';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const summary = turn => ({
  id: 'run-' + turn, kind: 'chat', status: 'running', conversationId: 'chat', deviceId: 'phone',
});
const timeout = turn => ({
  ...summary(turn), status: 'failed', reason: 'TIME_BUDGET', artifacts: [],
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

test('with a managed server desktop follows links without submitting another request', async t => {
  const { bench, api, calls, events, run } = fixture(t);
  bench.capabilities.maxContinuations = 2;
  api.getRun = async id => {
    const turn = Number(id.split('-')[1]);
    const record = timeout(turn);
    if (turn < 3) record.result.continuedBy = 'run-' + (turn + 1);
    return record;
  };
  await run();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.input.maxContinuations, 2);
  assert.deepEqual(events.filter(e => e.continuedBy).map(e => e.continuedBy), ['run-2', 'run-3']);
});

test('legacy services never trigger an extra POST from a timeout receipt', async t => {
  const { bench, calls, run } = fixture(t);
  await run();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.input.maxContinuations, undefined);
  assert.equal(bench.runs.chatChains.size, 0);
});

test('two already-finished children transfer takeover to the final ID and release the desktop once', async t => {
  const { bench, api, events, run } = fixture(t);
  bench.capabilities.maxContinuations = 2;
  api.getRun = async id => {
    const turn = Number(id.split('-')[1]);
    const record = timeout(turn);
    if (turn < 3) record.result.continuedBy = 'run-' + (turn + 1);
    else return { ...summary(turn), status: 'succeeded', artifacts: [] };
    return record;
  };
  await run();
  let emit;
  const ui = createSession({ onEvent(callback) { emit = callback; } }, () => ({}));
  ui.selected = 'phone';
  const s = ui.state();
  let refreshes = 0;
  bindEvents(ui, {
    status: {}, preview: { markFrame() {}, refresh() { refreshes++; } }, render() {}, refreshLibrary() {},
  });
  const records = events.filter(event => event.type === 'run');
  assert.deepEqual(records.map(event => event.record.id), ['run-1', 'run-1', 'run-2', 'run-3']);
  emit(records[0]);
  s.takeoverRun = 'run-1';
  s.stopping = true;
  emit(records[1]);
  assert.equal(s.active.id, 'run-2');
  emit(records[2]);
  assert.equal(s.active.id, 'run-3');
  assert.equal(s.takeoverRun, 'run-3');
  assert.equal(refreshes, 0);
  emit(records[3]);
  emit(records[0]); // Stale parent progress must not reopen the task.
  assert.equal(s.active, null);
  assert.equal(s.lastChatRun.id, 'run-3');
  assert.equal(s.stopping, false);
  assert.equal(refreshes, 1);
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

test('a mismatched child link does not attach a watcher or cause a new submission', async t => {
  const { bench, api, calls, events, run } = fixture(t);
  bench.capabilities.maxContinuations = 2;
  api.getRun = async id => id === 'run-1'
    ? { ...timeout(1), result: { ...timeout(1).result, continuedBy: 'run-2' } }
    : { ...summary(2), conversationId: 'other' };
  api.json = async () => ({ items: [] });
  await run();
  assert.equal(calls.length, 1);
  assert.equal(bench.runs.pendingSubmissions.size, 0);
  assert.equal(events.at(-1).record.cleanupError, 'AUTO_CONTINUATION_UNCONFIRMED');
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

test('a stop while reading the child link sends one cancellation to the service', { timeout: 3000 }, async t => {
  const { bench, api, calls, cancelled, start } = fixture(t);
  bench.capabilities.maxContinuations = 2;
  const reading = Promise.withResolvers(), response = Promise.withResolvers();
  api.getRun = async id => {
    if (id === 'run-1') return { ...timeout(1), result: { ...timeout(1).result, continuedBy: 'run-2' } };
    reading.resolve();
    await response.promise;
    return timeout(2);
  };
  const id = await start();
  const done = bench.watchers.get(id).done;
  await reading.promise;
  await bench.stop('phone', id);
  response.resolve();
  await done;
  assert.deepEqual(cancelled, ['run-1']);
  assert.equal(calls.length, 1);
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
  run('run-1', 'failed', 'run-2');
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
  run('run-1', 'failed', 'run-2');
  run('run-2', 'running');
  stop.reject(Error('API_UNREACHABLE'));
  await pending;
  assert.equal(ui.state().active.id, 'run-2');
  assert.equal(ui.$('chat-stop').disabled, false);
});
