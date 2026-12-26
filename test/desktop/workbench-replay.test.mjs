import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { bindRecordings } from '../../desktop/renderer/chat/recordings.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const deviceId = randomUUID(), chatId = randomUUID(), runId = randomUUID();
const recording = { platform: 'android', steps: [
  { action: 'tap', inApp: 'example.notes', id: 'open', reading: { label: '打开' } },
] };
const file = (source = recording) => ({
  stat: async () => ({ isFile: () => true, size: 250 }),
  readFile: async () => Buffer.from('\uFEFF' + JSON.stringify(source, null, 2).replaceAll('\n', '\r\n')),
});

function fixture(t) {
  const calls = [], events = [];
  const phone = { id: deviceId, platform: 'android', state: 'available' };
  const run = { id: runId, kind: 'replay', deviceId, status: 'queued', createdAt: new Date().toISOString() };
  const api = new ApiClient({ token: 'fixture', fetch: async (url, { method, body, headers }) => {
    const path = url.pathname;
    calls.push({ path, method, body: body && JSON.parse(body), key: headers.get('Idempotency-Key') });
    if (path === '/api/conversations/' + chatId + '/recording') return Response.json(recording);
    if (path === '/api/conversations/' + chatId) return Response.json({ deviceId }, { headers: { etag: '"v1"' } });
    if (path === '/api/devices/' + deviceId) return Response.json(phone);
    if (path === '/api/runs') return Response.json(run, { status: 202 });
    if (path === '/api/runs/' + runId + '/events') return Response.json({ items: [] });
    if (path === '/api/runs/' + runId)
      return Response.json({ ...run, status: 'succeeded', artifacts: [], result: { kind: 'replay', completedSteps: 1 } });
    return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  } });
  const bench = new Workbench(event => events.push(event), { api });
  t.after(() => bench.shutdown());
  return { bench, calls, events, phone };
}

test('recording export checks the selected conversation and produces portable JSON', async t => {
  const { bench, calls } = fixture(t);
  const text = await bench.exportRecording(deviceId, chatId, '"v1"');
  assert.deepEqual(JSON.parse(text), { schemaVersion: 1, ...recording });
  await assert.rejects(bench.exportRecording(deviceId, chatId, '"older"'), /PRECONDITION_FAILED/);
  await assert.rejects(bench.exportRecording(randomUUID(), chatId, '"v1"'), /UNKNOWN_CONVERSATION/);
  assert.ok(calls.every(call => call.method !== 'POST'));
});

test('opening and cancelling a recording stays local, with approval scoped to the selected device and service', async t => {
  const { bench, calls } = fixture(t);
  const open = () => bench.reviewRecording(file(), deviceId, 'android');
  await assert.rejects(bench.reviewRecording(file(), deviceId, 'ios'), /RECORDING_PLATFORM_MISMATCH/);
  await assert.rejects(bench.reviewRecording(file({ ...recording, steps: [{ action: 'tap', x: 0.2, y: 0.5 }] }),
    deviceId, 'android'), /UNSAFE_REPLAY_STEP/);
  const first = await open();
  bench.discardReplay(first.ticket);
  await assert.rejects(bench.confirmReplay(first.ticket, deviceId), /REPLAY_REVIEW_EXPIRED/);
  await assert.rejects(bench.confirmReplay((await open()).ticket, randomUUID()), /REPLAY_REVIEW_EXPIRED/);
  const pending = await open();
  bench.connection('offline');
  await assert.rejects(bench.confirmReplay(pending.ticket, deviceId), /REPLAY_REVIEW_EXPIRED/);
  assert.deepEqual(calls, []);
});

test('approval submits only the original recording once and follows its terminal result', async t => {
  const { bench, calls, phone, events } = fixture(t);
  const open = () => bench.reviewRecording(file({ ...recording, schemaVersion: 1 }), deviceId, 'android');
  phone.busy = true;
  await assert.rejects(bench.confirmReplay((await open()).ticket, deviceId), /DEVICE_BUSY/);
  phone.busy = false;
  const preview = await open();
  const original = JSON.parse(preview.source);
  preview.source = '{}';
  assert.equal(await bench.confirmReplay(preview.ticket, deviceId), runId);
  await bench.watchers.get(runId)?.done;
  await assert.rejects(bench.confirmReplay(preview.ticket, deviceId), /REPLAY_REVIEW_EXPIRED/);
  const posts = calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { deviceId, kind: 'replay', onBusy: 'reject', input: { recording: original } });
  assert.equal(posts[0].key, preview.ticket);
  assert.equal(events.at(-1).record.result.completedSteps, 1);
  assert.equal(events.at(-1).record.status, 'succeeded');
});

test('the review dialog requires explicit signoff, shows the device and clears all text on close', async () => {
  const calls = [], fields = new Map();
  const $ = id => {
    if (!fields.has(id)) fields.set(id, { focus() {}, showModal() { this.open = true; }, close() { this.open = false; } });
    return fields.get(id);
  };
  const ui = createSession({
    async reviewRecording() { return { ticket: 't', count: 1, source: '录制内容' }; },
    async discardReplay(ticket) { calls.push(['discard', ticket]); },
    async confirmReplay(ticket, id) { calls.push(['confirm', ticket, id]); },
  }, $);
  ui.selected = deviceId;
  ui.devices = [{ id: deviceId, platform: 'android', available: true, model: 'Test phone' }];
  ui.model = { connectionStatus: 'online', endpoint: 'https://service.invalid' };
  ui.recordings = bindRecordings(ui, { busy: (id, work) => work(ui.state(id)), message: assert.fail });
  await $('open-replay').onclick();
  assert.ok($('replay-target').textContent.includes(deviceId));
  assert.ok($('replay-target').textContent.includes(ui.model.endpoint));
  assert.equal($('replay-source').textContent, '录制内容');
  await $('replay-confirm').onclick();
  assert.deepEqual(calls, []);
  $('replay-cancel').onclick();
  assert.equal($('replay-source').textContent, '');
  assert.deepEqual(calls, [['discard', 't']]);
  await $('open-replay').onclick();
  $('replay-reviewed').checked = true;
  $('replay-reviewed').onchange();
  assert.equal(calls.length, 1);
  await $('replay-confirm').onclick();
  assert.deepEqual(calls[1], ['confirm', 't', deviceId]);
  assert.equal($('replay-dialog').open, false);
  assert.equal($('replay-source').textContent, '');
});

test('the preload accepts a single replay submission only during a trusted confirm click', async () => {
  let bridge, click;
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld(name, object) { bridge = object; } },
    ipcRenderer: { invoke: async (...args) => { calls.push(args); return { ok: true }; } },
  };
  runInNewContext(await readFile(new URL('../../desktop/preload.cjs', import.meta.url), 'utf8'), {
    require: () => electron,
    document: { getElementById: () => ({ open: true, checked: true }) },
    window: { addEventListener(name, callback) { if (name === 'click') click = callback; } },
  });
  const submit = () => bridge.confirmReplay('ticket', deviceId);
  const event = { eventPhase: 2, target: { id: 'replay-confirm' } };
  click({ ...event, isTrusted: false });
  await assert.rejects(submit(), /REPLAY_REVIEW_EXPIRED/);
  click({ ...event, isTrusted: true });
  await submit();
  await assert.rejects(submit(), /REPLAY_REVIEW_EXPIRED/);
  assert.deepEqual(calls, [['omu:request', 'confirmReplay', 'ticket', deviceId]]);
});
