import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../../desktop/renderer/state.mjs';
import { bindEvents } from '../../desktop/renderer/events.mjs';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { RunPreview } from '../../desktop/main/workbench/preview.mjs';

const at = '2026-11-25T10:00:00.000Z';
const deviceId = 'b91310a8-dc0a-4aac-8c4c-82caedf242ac';
const runId = '76a03ed3-818b-4380-b5ba-36d70cb42a9a';
const chatId = '246fc15f-75fc-41fe-836d-eaa72e26590a';
const artifact = {
  id: 'e3aa97ec-5851-4f11-9f89-9ff8ba221bc4', kind: 'screenshot', mediaType: 'image/png', createdAt: at,
};
const event = (sequence, type, data) => ({ sequence, type, at, data });
function sse(events) {
  return new Response(events.map((value) =>
    `id: ${value.sequence}\nevent: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`,
  ).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

const preferences = {
  config: () => ({ local: false, model: 'sample', useImages: true }),
};

test('A pending PNG does not block progress, and terminal verification reuses its image', { timeout: 4000 }, async t => {
  const screenshot = { ...artifact, observedAt: at, observationId: 'token' };
  const run = { id: runId, kind: 'chat', deviceId, status: 'running', artifacts: [screenshot] };
  const download = Promise.withResolvers();
  const progress = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const frames = [];
  let finished = false, requests = 0;
  const api = {
    json: async () => ({ items: [] }),
    getRun: async () => finished ? { ...run, status: 'succeeded', result: {
      frame: { observedAt: at, observationId: 'token', stable: true, controls: [] },
    } } : run,
    request: async () => { requests++; return download.promise; },
    async *events() {
      yield event(1, 'artifact.available', screenshot);
      yield event(2, 'run.progress', { name: 'Next step' });
      await delivered.promise;
      finished = true;
      yield event(3, 'run.status', { status: 'succeeded' });
    },
  };
  const bench = new Workbench(message => {
    if (message.type === 'frame') {
      frames.push(message.frame);
      delivered.resolve();
    }
    if (message.type === 'run' && message.record.events.length) progress.resolve();
  }, { api, preferences });
  t.after(() => bench.shutdown());
  bench.watch(api, bench.context().signal, run);
  const done = bench.watchers.get(runId).done;
  await progress.promise;
  assert.equal(requests, 1);
  assert.equal(frames.length, 0);
  download.resolve(new Response('png fixture', { headers: { 'Content-Type': 'image/png' } }));
  await done;
  assert.equal(requests, 1);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].observationId, undefined);
  assert.equal(frames[1].observationId, 'token');
  assert.equal(frames[0].image, frames[1].image);
});

test('Preview coalesces queued frames and never upgrades a mismatched capture', async () => {
  const read = [], shown = [];
  const first = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const preview = new RunPreview(new AbortController().signal, (_api, _signal, item) => {
    read.push(item.id);
    if (item.id === 'first') {
      first.resolve();
      return pending.promise;
    }
    return Promise.resolve(item.id);
  }, (image, _artifact, metadata) => shown.push({ image, metadata }), assert.fail);
  const frame = id => ({ ...artifact, id, observedAt: at, observationId: id });
  preview.show(null, frame('first'));
  await first.promise;
  preview.show(null, frame('intermediate'));
  preview.show(null, frame('last'));
  pending.resolve('first');
  await preview.finish(null, frame('last'), { observedAt: at, observationId: 'different', stable: true });
  assert.deepEqual(read, ['first', 'last']);
  assert.deepEqual(shown, [{ image: 'last', metadata: undefined }]);
});

test('The final capture joins an in-flight download and drops late frames after disposal', async () => {
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const shown = [];
  let reads = 0;
  const preview = new RunPreview(new AbortController().signal, () => {
    reads++;
    started.resolve();
    return pending.promise;
  }, (_, __, metadata) => shown.push(metadata?.observationId), assert.fail);
  const screen = { ...artifact, observedAt: at };
  preview.show(null, screen);
  await started.promise;
  const done = preview.finish(null, screen, { observedAt: at, observationId: 'verified' });
  pending.resolve('data');
  await done;
  preview.show(null, { ...screen, id: 'late' });
  await Promise.resolve();
  assert.deepEqual(shown, ['verified']);
  assert.equal(reads, 1);
});

test('A stalled final PNG is aborted and cannot retain the watcher or deliver a stale frame', { timeout: 3000 }, async () => {
  let signal;
  const pending = Promise.withResolvers();
  const shown = [];
  const preview = new RunPreview(new AbortController().signal, (_api, downloadSignal) => {
    signal = downloadSignal;
    return pending.promise;
  }, image => shown.push(image), assert.fail);
  await preview.finish(null, artifact);
  assert.equal(signal.aborted, true);
  pending.resolve('late');
  await Promise.resolve();
  assert.deepEqual(shown, []);
});

test('Desktop skips the extra refresh only for the displayed, fresh and stable terminal chat frame', async () => {
  const refreshButton = {};
  let emit, captures = 0;
  // Exercise the terminal event handler without mounting Electron.
  const ui = createSession({ onEvent(fn) { emit = fn; } }, id => id === 'refresh' ? refreshButton : {});
  ui.selected = 'phone';
  ui.devices = [{ id: ui.selected, available: true }];
  bindEvents(ui, {
    status: {}, preview: { refresh() { captures++; } },
    render() {}, refreshLibrary() {}, delay: fn => fn(),
  });
  const frame = { stable: true, observationId: 'final', observedAt: new Date().toISOString(), observationTtlMs: 60_000 };
  const check = (record = {}, shown = frame, loaded = true) => {
    const before = captures;
    ui.state().frame = shown;
    ui.displayedFrame = loaded ? shown : null;
    emit({ type: 'run', device: 'phone', record: {
      id: runId, mode: 'chat', status: 'succeeded', result: { frame }, ...record,
    } });
    return captures - before;
  };
  assert.equal(check(), 0);
  assert.equal(check({ status: 'needs_review', reason: 'DEVICE_LOCKED' }), 0);
  refreshButton.onclick();
  assert.equal(captures, 1); // manual refresh remains available after unlocking
  const ready = { ...frame, screenState: { power: 'awake', lock: 'unlocked' } };
  assert.equal(check({ status: 'needs_review', reason: 'DEVICE_LOCKED', result: { frame: ready } }, ready), 1);
  const swipe = { ...frame, blockedReason: 'DEVICE_LOCKED', screenState: { power: 'awake', lock: 'swipe' } };
  assert.equal(check({ status: 'needs_review', reason: 'DEVICE_LOCKED', result: { frame: swipe } }, swipe), 0);
  assert.equal(check({ status: 'needs_review', result: { frame, replyRequested: true } }), 0);
  assert.equal(check({ mode: 'script' }), 1);
  assert.equal(check({ status: 'failed' }), 1);
  assert.equal(check({ result: { captureError: 'SCREENSHOT_UNAVAILABLE' } }), 1);
  assert.equal(check({ result: { frame: { ...frame, stable: false } } }), 1);
  assert.equal(check({}, { ...frame, observationId: 'earlier' }), 1);
  assert.equal(check({}, { ...frame, observationTtlMs: 1, observedAt: new Date(Date.now() - 100).toISOString() }), 1);
  assert.equal(check({}, frame, false), 1);
});

test('Desktop watches HTTP chat progress, resumes SSE without duplication, and reads preview PNG separately', { timeout: 6000 }, async (t) => {
  const runPath = '/api/runs/' + runId;
  const submitted = { id: runId, deviceId, kind: 'chat', status: 'starting', createdAt: at, conversationId: chatId, lastEventId: 1 };
  const preview = event(3, 'artifact.available', artifact);
  const requests = [];
  let finished = false;
  let streams = 0;
  const api = new ApiClient({ baseURL: 'https://service.example', token: 'token', fetch: async (url, options) => {
    requests.push([url.pathname, options.method]);
    assert.equal(options.headers.get('Authorization'), 'Bearer token');
    if (url.pathname === '/api/runs' && options.method === 'POST') {
      assert.ok(options.headers.has('Idempotency-Key'));
      assert.deepEqual(JSON.parse(options.body), {
        deviceId, kind: 'chat', preview: true, input: { message: 'Open the feed.', modelProfile: 'sample', useImages: true },
      });
      return Response.json(submitted, { status: 202 });
    }
    if (url.pathname === runPath + '/events') {
      if (options.headers.get('Accept') !== 'text/event-stream') return Response.json({ items: [], lastEventId: finished ? 5 : 1 });
      if (++streams === 1) {
        assert.equal(options.headers.get('Last-Event-ID'), null);
        return sse([
          event(1, 'run.status', { status: 'running' }),
          event(2, 'run.progress', { name: '打开应用', status: 'dispatched' }), preview,
        ]);
      }
      assert.equal(options.headers.get('Last-Event-ID'), '3');
      finished = true;
      return sse([preview, event(4, 'run.progress', { name: '核对结果', status: 'observed' }),
        event(5, 'run.status', { status: 'succeeded' })]);
    }
    if (url.pathname === runPath + '/artifacts/' + artifact.id) {
      assert.equal(options.headers.get('Accept'), 'image/png');
      return new Response('png fixture', { headers: { 'Content-Type': 'image/png' } });
    }
    if (url.pathname === runPath) return Response.json({
      ...submitted, status: finished ? 'succeeded' : 'running', artifacts: finished ? [artifact] : [],
      result: finished ? { kind: 'chat', conversationId: chatId, turn: 1, answer: 'Opened.', modelCalls: 2 } : undefined,
    });
    assert.fail('Unexpected HTTP request ' + url.href);
  } });
  const frames = [];
  const terminal = Promise.withResolvers();
  const workbench = new Workbench((event) => {
    if (event.type === 'frame') frames.push(event.frame);
    if (event.type === 'run' && event.record.status === 'succeeded') terminal.resolve(event.record);
  }, { api, preferences });
  t.after(() => workbench.shutdown());

  assert.equal(await workbench.start(deviceId, 'chat', { message: 'Open the feed.' }), runId);
  const result = await terminal.promise;
  assert.equal(result.result.answer, 'Opened.');
  assert.equal(result.chatId, chatId);
  assert.deepEqual(result.events.map((entry) => entry.name), ['打开应用', '核对结果']);
  assert.equal(streams, 2);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].image, 'data:image/png;base64,' + Buffer.from('png fixture').toString('base64'));
  assert.equal(frames[0].observationId, undefined);
  await workbench.shutdown();
  assert.ok(requests.every((entry) => !entry[0].endsWith('/cancel')));
});

test('Desktop capture uses stable tokens for manual steps and keeps success distinct from a failed post-step screen', async (t) => {
  const sent = [];
  let captures = 0;
  const observationId = 'observation_1';
  const api = new ApiClient({ baseURL: 'https://service.example', token: 'token', fetch: async (url, options) => {
    if (url.pathname === '/api/runs') {
      const body = JSON.parse(options.body);
      sent.push(body);
      const id = body.kind === 'capture' ? 'capture-' + ++captures : 'step';
      return Response.json({ id, deviceId, kind: body.kind, status: 'starting', lastEventId: 1 }, { status: 202 });
    }
    if (url.pathname === '/api/runs/capture-1') return Response.json({
      id: 'capture-1', kind: 'capture', status: 'succeeded', artifacts: [artifact],
      result: { kind: 'capture', stable: true, observationId, controls: [] },
    });
    if (url.pathname === '/api/runs/capture-2') return Response.json({ status: 'failed', reason: 'SCREENSHOT_UNAVAILABLE' });
    if (url.pathname === '/api/runs/step') return Response.json({ status: 'succeeded', result: { action: 'tap' } });
    if (url.pathname.endsWith('/pending-actions')) return Response.json({ items: [] });
    if (url.pathname.endsWith('/artifacts/' + artifact.id)) return new Response('png fixture', { headers: { 'Content-Type': 'image/png' } });
    if (url.pathname === '/api/conversations/' + chatId) return Response.json({ deviceId }, { headers: { ETag: '"chat-1"' } });
    assert.fail('Unexpected HTTP request ' + url.href);
  } });
  const workbench = new Workbench(() => {}, { api, preferences });
  t.after(() => workbench.shutdown());
  workbench.capabilities = { limits: { observationTtlMs: 12_000 } };
  const { frame } = await workbench.refresh(deviceId);
  assert.equal(frame.observationId, observationId);
  assert.equal(frame.observationTtlMs, 12_000);
  const step = { action: 'tap', x: 0.5, y: 0.5 };
  assert.deepEqual(await workbench.action(deviceId, step, frame.observationId, chatId), {
    result: { action: 'tap', status: 'succeeded' }, captureError: 'SCREENSHOT_UNAVAILABLE',
  });
  assert.deepEqual(sent[1], {
    kind: 'step', deviceId, input: { step, observationId, conversationId: chatId, conversationETag: '"chat-1"' }, preview: true,
  });
});
