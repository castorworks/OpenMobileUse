import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { ApiError } from '../dist/api-client.js';
import { Workbench } from '../desktop/workbench.mjs';

const renderer = await readFile(new URL('../desktop/renderer.js', import.meta.url), 'utf8');
const historyUI = await readFile(new URL('../desktop/renderer-history.js', import.meta.url), 'utf8');
const messages = await readFile(new URL('../desktop/renderer-i18n.js', import.meta.url), 'utf8');
const record = { id: 'run', mode: 'script', started: '2026-01-01', status: 'running', lastEventId: 2 };

// Use the real event handler and button logic with the expensive painting stubbed out.
function desktop(history, runDetails) {
  let emit;
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { setAttribute() {}, dataset: {} });
    return elements.get(id);
  };
  const ui = runInNewContext(messages + '\n' + historyUI + '\n' + renderer + `
    function changeLanguage() {}
    function render() { renderButtons(); }
    function renderFrame() { displayedFrame = state().frame; renderButtons(); }
    function refreshLibrary() {}
    function refresh() {}
    selected = 'phone';
    devices = [{ id: selected, available: true }];
    state().draft = 'Test';
    ({ state, canAct, select: () => selectDevice(devices[0]), show: frame => markFrame(selected, frame),
       load: (chat, turn) => loadTurnDetails(selected, chat, turn) });
  `, {
    window: { omu: { onEvent(fn) { emit = fn; }, config: () => new Promise(() => {}), history, runDetails } },
    navigator: { language: 'en' }, document: { getElementById },
    ResizeObserver: class { observe() {} }, clearTimeout() {}, setTimeout() {},
  });
  return { ...ui, emit, button: getElementById };
}

test('A delayed history response cannot undo a terminal event or remove the script result', async () => {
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
  const turn = { runId: 'old', status: 'needs_review', reason: 'NO_PROGRESS' };
  const chat = { turns: [turn] };
  const first = ui.load(chat, turn);
  await ui.load(chat, turn);
  pending.resolve({ events: [], historyError: 'RUN_DETAILS_EXPIRED' });
  await first;
  await ui.load(chat, turn);
  assert.equal(requests, 1);
  assert.equal(turn.historyError, 'RUN_DETAILS_EXPIRED');
  assert.equal(turn.reason, 'NO_PROGRESS');
  assert.equal(turn.status, 'needs_review');
});

test('An unrecoverable watcher failure leaves no phantom run, even during history load', async t => {
  const delayed = Promise.withResolvers();
  const ui = desktop(() => delayed.promise);
  const selecting = ui.select();
  const api = { async json() { throw new ApiError('FORBIDDEN', 403); } };
  const bench = new Workbench(ui.emit, { api });
  t.after(() => bench.shutdown());
  bench.watch(api, bench.context().signal, { ...record, kind: 'script', deviceId: 'phone' });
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
  for (const blockedReason of ['DEVICE_LOCKED', 'SENSITIVE_OR_BLOCKED_SCREEN']) {
    ui.show({ ...frame, blockedReason });
    assert.equal(ui.state().diagnostic.controllable, false);
    assert.equal(ui.canAct(), false);
    assert.equal(ui.button('start').disabled, true);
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
  ui.emit({ type: 'run', device: 'phone', record: { ...record, status: 'needs_review', reason: 'DEVICE_LOCKED' } });
  assert.equal(ui.canAct(), false);
  assert.equal(ui.button('refresh').disabled, false);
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
