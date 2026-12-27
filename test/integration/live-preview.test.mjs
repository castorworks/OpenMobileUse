import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiClient } from '../../dist/api/client.js';
import { previewHeader, previewMediaType, readPreview } from '../../dist/api/preview.js';
import { createApiServer } from '../../dist/api/server.js';
import { visualView } from '../../dist/perception/capture.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

const scopes = ['devices:read', 'runs:submit', 'runs:read', 'artifacts:read'];
const headers = { 'Content-Type': previewMediaType };
const key = { format: 'h264', data: Buffer.from([0, 0, 1, 0x65]), keyFrame: true };
const delta = { format: 'h264', data: Buffer.from([0, 0, 1, 0x41]), keyFrame: false };
const png = { format: 'png', data: Buffer.alloc(120_000, 0x7f) };

test('Preview framing accepts fragmented records, heartbeats and multiple formats, and rejects invalid lengths', async () => {
  const frames = [key, delta, png, { format: 'jpeg', data: Buffer.of(8, 9) }];
  const data = Buffer.concat([previewHeader(), ...frames.flatMap(frame => [previewHeader(frame), frame.data])]);
  const stream = new ReadableStream({ start(controller) {
    for (let i = 0; i < 32; i++) controller.enqueue(data.subarray(i, i + 1));
    controller.enqueue(data.subarray(32));
    controller.close();
  } });
  let received = 0;
  assert.deepEqual(await Array.fromAsync(readPreview(new Response(stream, { headers }), () => received++)), frames);
  assert.equal(received, 5);
  for (const bytes of [Buffer.of(5, 0, 0, 0, 1), Buffer.of(2, 1, 0, 0, 1), Buffer.of(1, 0, 0, 0, 0),
    Buffer.of(0, 0, 0, 0, 1), data.subarray(0, 7), data.subarray(0, -1)]) {
    await assert.rejects(Array.fromAsync(readPreview(new Response(bytes, { headers }), () => {})), /API_INVALID_RESPONSE/);
  }
});

async function service(t, platform = 'android') {
  const directory = await mkdtemp(join(tmpdir(), 'omu-live-preview-'));
  const previous = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = directory;
  const data = new ApiData(directory);
  const token = data.issueToken('desktop-local', ['*'], ['*']).token;
  const started = [], stopped = [], target = { platform, id: 'private-id', model: 'Phone', available: true };
  const drivers = {
    async status(platform) { return { platform, available: platform === target.platform }; },
    async discover(platform) { return platform === target.platform ? [target] : []; },
    async open() { throw Error('unexpected Appium session'); },
    async close() {},
    async *preview(device, signal, images) {
      started.push({ device, images });
      try {
        if (!images) yield key;
        while (!signal.aborted) {
          await sleep(20, undefined, { signal });
          yield images ? png : delta;
        }
      } finally { stopped.push(device); }
    },
  };
  const server = await createApiServer({ directory, port: 0, drivers, desktopManaged: true, announceLocalConnection: true });
  const client = token => new ApiClient({ baseURL: server.url, token });
  const api = client(token);
  const id = (await api.json('/api/devices')).items[0].id;
  t.after(async () => {
    await server.close();
    data.close();
    if (previous === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previous;
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  });
  const preferences = { clientConfig: () => ({ baseURL: server.url, token, stateDirectory: directory }) };
  return { data, api, client, preferences, id, target, drivers, started, stopped, path: '/api/devices/' + id + '/preview' };
}

async function until(done) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await sleep(15);
  }
  assert.fail('preview did not reach the expected state');
}

test('Idle desktop gets binary frames with bounded IPC, switches streams, and leaves no run or screenshot', async t => {
  const { api, data, id, target, started, stopped } = await service(t);
  const sent = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  bench.livePreview(id, 'one', false);
  await until(() => sent.length);
  assert.deepEqual(sent[0], { type: 'livePreview', device: id, streamId: 'one', ...key });
  bench.live.ack('other');
  await sleep(80);
  assert.equal(sent.length, 1);
  bench.live.ack('one');
  await until(() => sent.length === 2);
  assert.equal(sent[1].keyFrame, false);
  assert.equal(started[0].device.id, target.id);
  bench.livePreview(id, 'two', true);
  await until(() => sent.length === 3 && stopped.length === 1);
  await bench.livePreview('', 'one', false);
  assert.equal(sent[2].streamId, 'two');
  assert.deepEqual(sent[2].data, png.data);
  assert.equal(started[1].images, true);
  assert.equal((await api.json('/api/devices/' + id)).busy, false);
  assert.deepEqual((await api.json('/api/runs')).items, []);
  assert.deepEqual(await readdir(data.artifactDir), []);
  await bench.shutdown();
  await until(() => stopped.length === 2);
  assert.equal(sent.length, 3);
});

test('Only authorized viewers can start capture and revocation or device removal stops an open stream', async t => {
  const { data, api, client, id, path, started, stopped, target } = await service(t);
  for (const excluded of scopes) {
    const user = data.issueToken('viewer', scopes.filter(p => p !== excluded), [id]);
    await assert.rejects(client(user.token).request(path), { status: 403 });
  }
  const wrong = data.issueToken('other', scopes, [randomUUID()]);
  await assert.rejects(client(wrong.token).request(path), { status: 404 });
  assert.equal(started.length, 0);
  const user = data.issueToken('viewer', scopes, [id]);
  const response = await client(user.token).request(path, { headers: { Accept: previewMediaType } });
  assert.match(response.headers.get('cache-control'), /no-store/);
  const frames = readPreview(response, () => {});
  assert.deepEqual((await frames.next()).value, key);
  data.revokeToken(user.id);
  await until(() => stopped.length === 1);
  for await (const frame of frames) assert.equal(frame.keyFrame, false);
  const next = readPreview(await api.request(path), () => {});
  assert.deepEqual((await next.next()).value, key);
  target.available = false;
  await api.json('/api/devices?refresh=true');
  await until(() => stopped.length === 2);
  await next.return();
  await assert.rejects(api.request(path), { status: 409 });
});

test('A reassigned network address cannot expose another phone or accept a gesture for it', async t => {
  const { api, client, data, id, path, target } = await service(t);
  Object.assign(target, { connection: 'network', hardwareKey: 'original' });
  await api.json('/api/devices?refresh=true');
  const viewer = client(data.issueToken('viewer', scopes, [id]).token);
  const response = await viewer.request(path + '?images=true');
  const frames = readPreview(response, () => {});
  assert.deepEqual((await frames.next()).value, png);
  target.hardwareKey = 'replacement';
  for await (const frame of frames) assert.equal(frame.format, 'png');
  assert.equal((await api.json('/api/devices')).items[0].state, 'conflict');
  await assert.rejects(viewer.submitRun(liveStep(id, {
    id: response.headers.get('X-OMU-Preview'), frame: 1, width: 540, height: 960,
  })), { status: 409 });
});

test('A read-only preview releases its producer when the idle local service restarts', async t => {
  const { api, path, stopped } = await service(t);
  const instance = (await api.request('/healthz')).headers.get('X-OMU-Instance');
  const stream = readPreview(await api.request(path), () => {});
  await stream.next();
  const response = await api.request('/api/local/stop-if-idle', { method: 'POST', headers: { 'X-OMU-Instance': instance } });
  assert.equal(response.status, 204);
  await until(() => stopped.length === 1);
  await stream.return();
});

test('Live view coexists with a capture, closes other subjects’ viewers, and continues after the run', async t => {
  const { data, client, id, path, drivers, stopped } = await service(t);
  const owner = client(data.issueToken('owner', scopes, [id]).token);
  const other = client(data.issueToken('other', scopes, [id]).token);
  const first = readPreview(await owner.request(path), () => {});
  const second = readPreview(await other.request(path), () => {});
  assert.deepEqual((await first.next()).value, key);
  assert.deepEqual((await second.next()).value, png);
  const gate = Promise.withResolvers();
  let processing = false;
  drivers.open = async (_target, _dispatch, _mode, signal) => {
    const view = { app: 'test', window: 'test', width: 1, height: 1, rotation: 0, controls: [] };
    return {
      close: async () => {},
      device: {
        snapshot: async () => view,
        screenshot: async () => {
          processing = true;
          signal.addEventListener('abort', () => gate.resolve(), { once: true });
          await gate.promise;
          return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
        },
      },
    };
  };
  const run = await owner.submitRun({ kind: 'capture', deviceId: id, input: {} });
  try {
    await until(() => processing && stopped.length === 1);
    await assert.rejects(other.request(path), { status: 409 });
    assert.deepEqual((await first.next()).value, delta);
    await second.return();
  } finally { gate.resolve(); }
  assert.equal((await owner.waitRun(run.id)).status, 'succeeded');
  assert.deepEqual((await first.next()).value, delta);
  await first.return();
});

const tap = { action: 'tap', x: 0.25, y: 0.75 };
const swipe = { action: 'swipe', fromX: 0.5, fromY: 0.85, toX: 0.5, toY: 0.2, durationMs: 275 };
const liveStep = (deviceId, livePreview, step = tap, extra = {}) =>
  ({ deviceId, kind: 'step', input: { step, livePreview, ...extra } });

// Only the devices are fake. Exercise the HTTP contract, run scheduler, device
// lock and guarded dispatch, including the recording path, on one open stream.
async function interactive(t, platform = 'harmony') {
  const env = await service(t, platform);
  const { drivers, path, stopped } = env;
  const view = { app: 'example.app', window: 'main', width: 1080, height: 1920, rotation: 0, controls: [] };
  const phone = { view, actions: [], opened: 0 };
  drivers.open = async (_target, dispatch) => {
    phone.opened++;
    const perform = async step => {
      await phone.beforeDispatch?.();
      await dispatch(step.kind, async () => {
        phone.actions.push(step);
        if (phone.lostReceipt) throw Error('DRIVER_CONNECTION_LOST');
      });
    };
    return {
      device: {
        snapshot: async () => phone.snapshot ? phone.snapshot() : phone.view,
        isLocked: async () => !!phone.locked,
        perform,
        back: () => perform({ kind: 'back' }),
      },
      close: async () => {},
    };
  };
  // Emit only on demand so the frame number under test cannot race a timer.
  let more;
  drivers.preview = async function* (device, signal) {
    const wake = () => more.resolve();
    signal.addEventListener('abort', wake, { once: true });
    try {
      for (let frame = key; !signal.aborted; frame = await more.promise) {
        more = Promise.withResolvers();
        yield frame;
      }
    } finally {
      signal.removeEventListener('abort', wake);
      stopped.push(device);
    }
  };
  async function connect(api = env.api) {
    const response = await api.request(path, { headers: { Accept: previewMediaType } });
    const id = response.headers.get('X-OMU-Preview');
    assert.match(id, /^[\da-f-]{36}$/i);
    const frames = readPreview(response, () => {});
    let frame = 0;
    return {
      async next(payload = frame ? delta : key) {
        if (frame) more.resolve(payload);
        assert.deepEqual((await frames.next()).value, payload);
        return { id, frame: ++frame, width: 540, height: 960 };
      },
      close: () => frames.return(),
    };
  }
  return { ...env, phone, connect };
}

test('One open preview accepts taps, swipes and Back with portable conversation recording', async t => {
  const { api, id, phone, connect, stopped } = await interactive(t);
  const stream = await connect();
  const created = await api.request('/api/conversations', { method: 'POST', body: { deviceId: id } });
  const conversationId = (await created.json()).id;
  const conversation = '/api/conversations/' + conversationId;
  const steps = [tap, swipe, { action: 'back' }];
  for (const step of steps) {
    const response = await api.request(conversation);
    await response.json();
    const request = liveStep(id, await stream.next(), step, {
      conversationId, conversationETag: response.headers.get('etag'),
    });
    const idempotencyKey = randomUUID();
    const summary = await api.submitRun(request, { idempotencyKey });
    const run = await api.waitRun(summary.id, { intervalMs: 10 });
    assert.equal(run.status, 'succeeded', run.reason);
    assert.equal(run.artifacts.some(artifact => artifact.kind === 'screenshot'), false);
    assert.equal((await api.submitRun(request, { idempotencyKey })).id, summary.id);
  }
  assert.deepEqual(phone.actions, [
    { kind: 'tap', point: { x: tap.x, y: tap.y } },
    { kind: 'swipe', from: { x: swipe.fromX, y: swipe.fromY }, to: { x: swipe.toX, y: swipe.toY }, duration: 275 },
    { kind: 'back' },
  ]);
  const recording = await api.json(conversation + '/recording');
  assert.deepEqual(recording.steps, steps.map(step => ({
    ...step, inApp: phone.view.app, screen: { width: 1080, height: 1920, rotation: 0, anchors: [] },
  })));
  assert.equal(stopped.length, 0);
  await stream.next();
  await stream.close();
});

test('standalone manual skill taps use native targets before dispatch without saving a recording', async t => {
  const { api, id, phone, connect, data, client } = await interactive(t);
  const stream = await connect();
  const target = {
    id: 'search.icon', labels: ['Search'], role: 'Button', enabled: true, clickable: true, editable: false,
    secret: false, focused: false, bounds: { x: 240, y: 1400, width: 100, height: 100 },
  };
  phone.view.controls.push(target);
  phone.beforeDispatch = () => { phone.view.controls = []; };
  const command = liveStep(id, await stream.next(), tap, { recordSkill: true });
  const key = randomUUID();
  const accepted = await api.submitRun(command, { idempotencyKey: key });
  const run = await api.waitRun(accepted.id, { intervalMs: 10, signal: AbortSignal.timeout(5000) });
  assert.equal(run.status, 'succeeded', run.reason);
  assert.deepEqual(run.result.skillStep, { action: 'tap', inApp: 'example.app', id: 'search.icon', role: 'Button',
    reading: { label: 'Search' } });
  assert.deepEqual(run.artifacts, []);
  assert.equal((await api.submitRun(command, { idempotencyKey: key })).id, accepted.id);
  assert.equal(phone.actions.length, 1);
  assert.equal(phone.actions[0].kind, 'tap');
  const row = data.db.prepare('SELECT request,job,result FROM service_runs WHERE id=?').get(accepted.id);
  assert.doesNotMatch(JSON.stringify(row), /search.icon|skillStep|livePreview/);
  const limited = client(data.issueToken('desktop-local', ['runs:read'], [id]).token);
  assert.equal((await limited.getRun(accepted.id)).result.skillStep, undefined);
  assert.equal((await api.getRun(accepted.id)).result.skillStep.id, 'search.icon');
  const held = await api.submitRun(liveStep(id, await stream.next(), { ...tap, action: 'longPress' }, { recordSkill: true }));
  const long = await api.waitRun(held.id, { intervalMs: 10, signal: AbortSignal.timeout(5000) });
  assert.equal(long.status, 'succeeded', long.reason);
  assert.equal(long.result.skillStep.action, 'longPress');
  assert.equal(phone.actions.length, 2);
  await stream.close();
});

test('Live gesture credentials are bound to the device, token, delivered frames and open connection', async t => {
  const { api, id, phone, connect, data, client, drivers, target, stopped } = await interactive(t);
  const other = { ...target, id: 'different-phone', model: 'Other' };
  drivers.discover = async platform => platform === target.platform ? [target, other] : [];
  const devices = (await api.json('/api/devices?refresh=true')).items;
  const second = devices.find(device => device.id !== id).id;
  const token = data.issueToken('viewer', scopes, [id, second]);
  const viewer = client(token.token);
  const stream = await connect(viewer);
  const live = await stream.next();
  const attempt = liveStep(id, live);
  const stale = { code: 'STALE_OBSERVATION' };
  const sibling = client(data.issueToken('viewer', scopes, [id]).token);
  const limited = client(data.issueToken('viewer', ['runs:submit'], [id]).token);
  await assert.rejects(limited.submitRun(attempt), { status: 403 });
  await assert.rejects(sibling.submitRun(attempt), stale);
  await assert.rejects(viewer.submitRun(liveStep(second, live)), stale);
  await assert.rejects(viewer.submitRun(liveStep(id, { ...live, id: randomUUID() })), stale);
  await assert.rejects(viewer.submitRun(liveStep(id, { ...live, frame: live.frame + 1 })), stale);
  await assert.rejects(viewer.submitRun(liveStep(id, live, tap, {
    conversationId: randomUUID(), conversationETag: '"1"',
  })), { status: 403 });
  await stream.close();
  await until(() => stopped.length === 1);
  const replacement = await connect(viewer);
  const fresh = await replacement.next();
  assert.notEqual(fresh.id, live.id);
  await assert.rejects(viewer.submitRun(attempt), stale);
  data.revokeToken(token.id);
  await assert.rejects(viewer.submitRun(liveStep(id, fresh)), { status: 401 });
  await replacement.close();
  assert.equal(phone.opened, 0);
});

test('Old frames expire and a switch from video to images immediately invalidates the previous format', async t => {
  const { api, id, phone, connect } = await interactive(t);
  const stream = await connect();
  const first = await stream.next();
  for (let i = 0; i < 64; i++) await stream.next();
  await assert.rejects(api.submitRun(liveStep(id, first)), { code: 'STALE_OBSERVATION' });
  const video = await stream.next();
  const image = await stream.next(png);
  await assert.rejects(api.submitRun(liveStep(id, video)), { code: 'STALE_OBSERVATION' });
  const run = await api.submitRun(liveStep(id, image));
  assert.equal((await api.waitRun(run.id, { intervalMs: 10 })).status, 'succeeded');
  assert.equal(phone.actions.length, 1);
  await stream.close();
});

test('A preview can only authorize direct gestures and cannot queue or combine with an observation', async t => {
  const { api, id, phone, connect } = await interactive(t);
  const stream = await connect();
  const live = await stream.next();
  for (const request of [
    liveStep(id, live, { action: 'tap', id: 'button' }),
    liveStep(id, live, { action: 'input', text: 'hello' }),
    liveStep(id, live, { action: 'ensureDeviceReady' }),
    liveStep(id, live, { ...tap, x: -0.1 }),
    liveStep(id, { ...live, height: 0 }),
    liveStep(id, live, tap, { observationId: randomUUID() }),
    { ...liveStep(id, live), onBusy: 'queue', startWithinMs: 5000 },
    { ...liveStep(id, live), preview: true },
    { deviceId: id, kind: 'step', input: { step: tap } },
  ]) {
    await assert.rejects(api.submitRun(request), error => [400, 422].includes(error.status));
  }
  assert.equal(phone.opened, 0);
  assert.deepEqual((await api.json('/api/runs')).items, []);
  await stream.close();
});

test('Blocking a second gesture and disconnecting before dispatch leave the phone untouched', async t => {
  const { api, id, phone, connect, stopped } = await interactive(t);
  const stream = await connect();
  const gate = Promise.withResolvers();
  let performing = false;
  phone.beforeDispatch = () => { performing = true; return gate.promise; };
  const run = await api.submitRun(liveStep(id, await stream.next()));
  try {
    await until(() => performing);
    await assert.rejects(api.submitRun(liveStep(id, await stream.next(), swipe)), { code: 'DEVICE_BUSY' });
    await stream.close();
    await until(() => stopped.length === 1);
  } finally { gate.resolve(); }
  const final = await api.waitRun(run.id, { intervalMs: 10 });
  assert.notEqual(final.status, 'succeeded');
  assert.deepEqual(phone.actions, []);
  assert.equal((await api.json('/api/devices/' + id)).needsReview, false);
});

test('live gestures retry incomplete reads only and record a distinct reason for every rejected check', async t => {
  const { api, data, id, phone, connect } = await interactive(t, 'android');
  const stream = await connect();
  const attempt = async (view, reason, check) => {
    let reads = 0;
    phone.snapshot = () => view(++reads);
    const run = await api.submitRun(liveStep(id, await stream.next(), swipe));
    const result = await api.waitRun(run.id, { intervalMs: 10 });
    assert.equal(result.reason, reason);
    assert.equal(result.status, reason ? 'failed' : 'succeeded');
    const diagnostics = data.db.prepare('SELECT data FROM service_events WHERE runId=? AND type=?')
      .all(run.id, 'run.progress').map(({ data }) => JSON.parse(data));
    assert.deepEqual(diagnostics, [{ name: check, status: reason ?? 'OBSERVATION_INCOMPLETE' }]);
    return reads;
  };
  const blank = 'ANDROID_VISUAL_SCREENSHOT_BLANK';
  assert.equal(await attempt(n => {
    if (n < 3) throw Error('OBSERVATION_INCOMPLETE: ' + blank);
    return phone.view;
  }, undefined, blank), 4);
  assert.equal(phone.actions.length, 1);
  assert.equal(await attempt(n => n === 1 ? phone.view : { ...phone.view, window: 'other' },
    'STALE_OBSERVATION', 'FOREGROUND_WINDOW_CHANGED'), 2);
  assert.equal(await attempt(() => { throw Error('STALE_OBSERVATION: ANDROID_VISUAL_FOCUS_CHANGED'); },
    'STALE_OBSERVATION', 'ANDROID_VISUAL_FOCUS_CHANGED'), 1);
  assert.equal(await attempt(() => ({ ...phone.view, controls: [{ secret: true }] }),
    'SENSITIVE_OR_BLOCKED_SCREEN', 'SCREEN_SECRET_CONTROL'), 1);
  assert.equal(await attempt(() => ({ ...phone.view, width: 1920, height: 1080 }),
    'STALE_OBSERVATION', 'LIVE_ASPECT_RATIO_CHANGED'), 1);
  assert.equal(phone.actions.length, 1);
  await stream.close();
});

test('Live taps honor current orientation, lock and sensitive screen checks', async t => {
  const { api, id, phone, connect } = await interactive(t, 'android');
  const stream = await connect();
  const attempt = async () => {
    const run = await api.submitRun(liveStep(id, await stream.next()));
    return api.waitRun(run.id, { intervalMs: 10 });
  };
  const portrait = phone.view;
  phone.view = { ...portrait, rotation: 90, width: 1920, height: 1080 };
  assert.equal((await attempt()).reason, 'STALE_OBSERVATION');
  let reads = 0;
  phone.snapshot = () => reads++ ? { ...portrait, window: 'other' } : portrait;
  assert.equal((await attempt()).reason, 'STALE_OBSERVATION');
  phone.snapshot = undefined;
  phone.view = portrait;
  phone.locked = true;
  assert.equal((await attempt()).reason, 'DEVICE_LOCKED');
  phone.locked = false;
  phone.view = { ...portrait, controls: [{ secret: true }] };
  assert.equal((await attempt()).reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.deepEqual(phone.actions, []);
  await stream.close();
});

test('An uncertain live action is not repeated and blocks further gestures for review', async t => {
  const { api, id, phone, connect } = await interactive(t);
  const stream = await connect();
  phone.lostReceipt = true;
  const run = await api.submitRun(liveStep(id, await stream.next(), swipe));
  assert.equal((await api.waitRun(run.id, { intervalMs: 10 })).reason, 'ACTION_OUTCOME_UNKNOWN');
  await assert.rejects(api.submitRun(liveStep(id, await stream.next())), { code: 'PENDING_ACTION_REVIEW_REQUIRED' });
  assert.equal(phone.actions.length, 1);
  assert.equal((await api.json('/api/devices/' + id)).needsReview, true);
  await stream.close();
});

test('Workbench keeps the stream credential private and only dispatches for the selected stream', async t => {
  const { api, id, phone, stopped } = await interactive(t, 'ios');
  const sent = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  bench.livePreview(id, 'visible', false);
  await until(() => sent.length);
  assert.deepEqual(sent[0], { type: 'livePreview', device: id, streamId: 'visible', ...key });
  bench.live.ack('visible');
  await assert.rejects(bench.liveAction(id, 'old', tap, 540, 960), /STALE_OBSERVATION/);
  await assert.rejects(bench.liveAction(randomUUID(), 'visible', tap, 540, 960), /STALE_OBSERVATION/);
  await assert.rejects(bench.liveAction(id, 'visible', tap, 540, 0), /INVALID_PARAMETER/);
  await assert.rejects(bench.liveAction(id, 'visible', { action: 'goHome' }, 540, 960), /INVALID_STEP/);
  await assert.rejects(bench.liveAction(id, 'visible', tap, 540, 960, undefined, undefined, 2), /STALE_OBSERVATION/);
  await assert.rejects(bench.liveAction(id, 'visible', { action: 'back' }, 540, 960, undefined, undefined, 1),
    /BACK_REQUIRES_IOS_NAVIGATION_SELECTOR_ONLY/);
  const { result } = await bench.liveAction(id, 'visible', tap, 540, 960, undefined, undefined, 1);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(stopped.length, 0);
  await bench.livePreview('', 'visible', false);
  await assert.rejects(bench.liveAction(id, 'visible', tap, 540, 960), /STALE_OBSERVATION/);
  assert.deepEqual(phone.actions, [{ kind: 'tap', point: { x: tap.x, y: tap.y } }]);
});

async function appiumPreview(t, platform = 'android') {
  const env = await interactive(t, platform);
  const { drivers, data, phone, api, id } = env;
  const events = [], bindings = [];
  const screenshot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAkAAAAQCAIAAABLKsIUAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQYlWP4jxswjMphBYMpXACdyK5gE3mnxQAAAABJRU5ErkJggg==', 'base64');
  drivers.open = async (_target, dispatch) => {
    const session = ++phone.opened;
    events.push('open ' + session);
    const bind = current => {
      bindings.push(current);
      return {
        snapshot: async () => phone.view,
        screenshot: async () => screenshot,
        perform: step => current(step.kind, async () => { phone.actions.push(step.kind); }),
      };
    };
    return {
      owned: { endpoint: 'http://127.0.0.1:4723', sessionId: 'session-' + session, ports: [8200 + session] },
      device: bind(dispatch),
      rebind: bind,
      async close() {
        events.push('close ' + session);
        await phone.beforeClose?.();
      },
    };
  };
  const owners = () => data.db.prepare('SELECT runId, descriptor FROM service_owned_sessions WHERE deviceId = ?')
    .all(id).map(row => [row.runId, JSON.parse(row.descriptor).sessionId]);
  async function run(request) {
    const submitted = await api.submitRun(request);
    const completed = await api.waitRun(submitted.id, { intervalMs: 10 });
    assert.equal(completed.status, 'succeeded', completed.reason);
    return completed;
  }
  return { ...env, run, events, bindings, owners, screenshot };
}

test('A gesture overtaken during driver startup is dropped and the next one uses the ready session', async t => {
  const { api, data, id, phone, connect, drivers, run, events } = await appiumPreview(t);
  const stream = await connect();
  const first = await stream.next();
  const open = drivers.open;
  const scans = [];
  const discover = drivers.discover;
  drivers.discover = platform => { scans.push(platform); return discover(platform); };
  drivers.open = async (...args) => {
    const session = await open(...args);
    await stream.next();
    await sleep(1050);
    return session;
  };
  const submitted = await api.submitRun(liveStep(id, first));
  const rejected = await api.waitRun(submitted.id, { intervalMs: 10 });
  assert.equal(rejected.reason, 'STALE_OBSERVATION');
  assert.equal(JSON.parse(data.db.prepare('SELECT data FROM service_events WHERE runId=? AND type=?')
    .get(submitted.id, 'run.progress').data).name, 'LIVE_FRAME_EXPIRED');
  assert.deepEqual(phone.actions, []);
  await run(liveStep(id, await stream.next(), swipe));
  assert.deepEqual(scans, ['android', 'android']);
  assert.deepEqual(phone.actions, ['swipe']);
  assert.deepEqual(events, ['open 1']);
  await stream.close();
});

test('A capture and consecutive live steps reuse one Appium session with fresh dispatch and ownership', async t => {
  const { api, id, phone, connect, run, events, bindings, owners } = await appiumPreview(t);
  const stream = await connect();
  const first = await stream.next();
  const capture = await run({ deviceId: id, kind: 'capture', input: {} });
  assert.deepEqual(owners(), [[capture.id, 'session-1']]);
  const tapped = await run(liveStep(id, first));
  assert.deepEqual(owners(), [[tapped.id, 'session-1']]);
  const swiped = await run(liveStep(id, await stream.next(), swipe));
  assert.deepEqual(owners(), [[swiped.id, 'session-1']]);
  assert.deepEqual(events, ['open 1']);
  assert.equal(new Set(bindings).size, 3);
  assert.deepEqual(phone.actions, ['tap', 'swipe']);
  assert.equal((await api.json('/api/devices/' + id)).busy, false);

  // An interrupted close must remain recoverable until Appium confirms it.
  const gate = Promise.withResolvers();
  phone.beforeClose = () => gate.promise;
  try {
    await stream.close();
    await until(() => events.includes('close 1'));
    assert.deepEqual(owners(), [[swiped.id, 'session-1']]);
  } finally { gate.resolve(); }
  await until(() => owners().length === 0);
  assert.deepEqual(events, ['open 1', 'close 1']);
});

test('an Android visual diagnosis keeps the same viewer ready for guarded taps', async t => {
  const { id, phone, connect, run, events, owners } = await appiumPreview(t);
  const stream = await connect();
  const first = await stream.next();
  phone.view.visualFallback = { fingerprint: 'image' };
  const diagnostic = await run({ deviceId: id, kind: 'diagnose', input: {} });
  assert.equal(diagnostic.result.visualFallback, true);
  assert.deepEqual(owners(), [[diagnostic.id, 'session-1']]);
  const tapped = await run(liveStep(id, first));
  assert.equal(tapped.result.visualFallback, true);
  assert.deepEqual(events, ['open 1']);
  delete phone.view.visualFallback;
  const normal = await run(liveStep(id, await stream.next(), swipe));
  assert.equal(normal.result.visualFallback, undefined);
  assert.deepEqual(phone.actions, ['tap', 'swipe']);
  await stream.close();
  await until(() => owners().length === 0);
});

test('A diagnostic releases the warm iPhone session before opening its own while video continues', async t => {
  const { id, connect, run, events, stopped, owners } = await appiumPreview(t, 'ios');
  const stream = await connect();
  await run(liveStep(id, await stream.next()));
  const diagnostic = await run({ deviceId: id, kind: 'diagnose', input: {} });
  assert.equal(diagnostic.result.controllable, true);
  assert.deepEqual(events, ['open 1', 'close 1', 'open 2', 'close 2']);
  assert.deepEqual(owners(), []);
  assert.equal(stopped.length, 0);
  const resumed = await run(liveStep(id, await stream.next(), swipe));
  assert.deepEqual(owners(), [[resumed.id, 'session-3']]);
  await stream.close();
  await until(() => owners().length === 0);
});

test('an idle close with a lost reply reconciles the original session without replaying its tap', async t => {
  const { api, id, drivers, phone, connect, run, events, owners } = await appiumPreview(t);
  const stream = await connect();
  const first = await run(liveStep(id, await stream.next()));
  const recovered = [], gate = Promise.withResolvers();
  drivers.recover = async owned => { recovered.push(owned); await gate.promise; };
  phone.beforeClose = () => { throw Error('APPIUM_TIMEOUT'); };
  try {
    await stream.close();
    await until(() => recovered.length);
    assert.deepEqual(owners(), [[first.id, 'session-1']]);
    assert.deepEqual(recovered, [{ endpoint: 'http://127.0.0.1:4723', sessionId: 'session-1', ports: [8201] }]);
    await assert.rejects(api.submitRun({ deviceId: id, kind: 'capture', input: {} }),
      { code: 'DEVICE_SESSION_CLOSE_FAILED' });
  } finally { gate.resolve(); }
  await until(() => !owners().length);
  phone.beforeClose = undefined;
  await run({ deviceId: id, kind: 'capture', input: {} });
  assert.deepEqual(phone.actions, ['tap']);
  assert.deepEqual(events, ['open 1', 'close 1', 'open 2', 'close 2']);
  assert.equal(recovered.length, 1);
});

test('A failed idle close keeps the recovery descriptor and prevents a second Appium session', async t => {
  const { api, id, phone, connect, run, events, owners } = await appiumPreview(t);
  const stream = await connect();
  const first = await run(liveStep(id, await stream.next()));
  phone.beforeClose = () => { throw Error('APPIUM_DISCONNECTED'); };
  await stream.close();
  await until(() => events.includes('close 1'));
  assert.deepEqual(owners(), [[first.id, 'session-1']]);
  await assert.rejects(api.submitRun({ deviceId: id, kind: 'capture', input: {} }),
    { code: 'DEVICE_SESSION_CLOSE_FAILED' });
  assert.deepEqual(events, ['open 1', 'close 1']);
});

test('A queued step cannot reopen Appium if the idle session fails to close while waiting for a lock', async t => {
  const { withDevice } = await import('../../dist/devices/session.js');
  const { api, id, target, drivers, phone, connect, run, events, owners } = await appiumPreview(t);
  const stream = await connect();
  const first = await run(liveStep(id, await stream.next()));
  const discover = drivers.discover;
  let scanned = false;
  drivers.discover = async platform => {
    if (platform === target.platform) scanned = true;
    return discover(platform);
  };
  const queued = await withDevice(target, randomUUID(), async () => {
    const pending = await api.submitRun({
      deviceId: id, kind: 'step', onBusy: 'queue', startWithinMs: 5000, input: { step: { action: 'goHome' } },
    });
    // Let the worker finish its initial checks and block on the external lock.
    await until(() => scanned);
    assert.equal((await api.json('/api/runs/' + pending.id)).status, 'queued');
    phone.beforeClose = () => { throw Error('APPIUM_DISCONNECTED'); };
    await stream.close();
    await until(() => events.includes('close 1'));
    assert.equal((await api.json('/api/devices/' + id)).errorCode, 'DEVICE_SESSION_CLOSE_FAILED');
    return pending;
  });
  const result = await api.waitRun(queued.id, { intervalMs: 10 });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'DEVICE_SESSION_CLOSE_FAILED');
  assert.deepEqual(events, ['open 1', 'close 1']);
  assert.deepEqual(phone.actions, ['tap']);
  assert.deepEqual(owners(), [[first.id, 'session-1']]);
});

const displayed = { frame: 1, width: 540, height: 960 };
const controlScopes = [...scopes, 'devices:control'];

// Use the real HTTP stream, including capability records. Only the phone's
// encoder and persistent control socket are simulated.
async function nativePreview(t, platform = 'android') {
  const env = await appiumPreview(t, platform);
  const { api, drivers, id, path, phone, started, stopped } = env;
  const touches = [];
  drivers.touchView = async () => phone.view;
  drivers.preview = async function* (device, signal, images, bind) {
    let next;
    const emit = frame => next.resolve(frame);
    const stop = () => emit();
    const send = ({ phase, x, y }) => {
      if (phase === 'down') phone.lastDown = performance.now();
      touches.push({ phase, x, y });
      if (phone.disconnected) throw Error('SOCKET_CLOSED');
      if (phase === 'up' || phase === 'cancel') return phone.pendingRelease;
    };
    const source = { emit, bind, closed: false };
    started.push(source);
    signal.addEventListener('abort', stop, { once: true });
    try {
      bind?.(send, phone.clipboard);
      for (let frame = images ? png : key; !signal.aborted; frame = await next.promise) {
        next = Promise.withResolvers();
        yield frame;
      }
    } finally {
      signal.removeEventListener('abort', stop);
      source.closed = true;
      stopped.push(device);
    }
  };
  async function connect(user = api, optIn = true, images = false, clipboard = false) {
    const capabilities = [];
    const response = await user.request(path + (images ? '?images=true' : ''), {
      headers: { Accept: previewMediaType, ...(optIn && { 'X-OMU-Touch': '1' }),
        ...(clipboard && { 'X-OMU-Clipboard': '1' }) },
    });
    const frames = readPreview(response, () => {}, (ready, clipboard) => capabilities.push(clipboard ? 'clipboard' : ready));
    assert.deepEqual((await frames.next()).value, images ? png : key);
    const source = started.at(-1);
    const reference = { ...displayed, id: response.headers.get('X-OMU-Preview') };
    let sequence = 0, gestureId = randomUUID();
    return {
      capabilities, reference,
      event(phase, fields = {}) {
        if (phase === 'down') gestureId = randomUUID();
        return { ...reference, gestureId, phase, sequence: ++sequence, x: tap.x, y: tap.y, ...fields };
      },
      clipboard(action, text) {
        return { ...reference, sequence: ++sequence, action, ...(text !== undefined && { text }) };
      },
      async next(frame = delta) {
        source.emit(frame);
        assert.deepEqual((await frames.next()).value, frame);
        reference.frame++;
      },
      async close() {
        await frames.return();
        await until(() => source.closed);
      },
    };
  }
  const post = (body, user = api, deviceId = id) =>
    user.json('/api/devices/' + deviceId + '/preview/touch', { method: 'POST', body });
  return { ...env, connect, post, touches };
}

test('Android video advancing on the same stream never expires direct touches or relaxes text checks', async t => {
  const { api, connect, post, touches, send } = await clipboardPreview(t);
  const stream = await connect(api, true, false, true);
  const frame = stream.reference.frame;
  for (let i = 0; i < 65; i++) await stream.next();
  await post(stream.event('down', { frame }));
  await post(stream.event('up', { frame }));
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up']);
  await assert.rejects(send({ ...stream.clipboard('copy'), frame }), { code: 'STALE_OBSERVATION' });
  await assert.rejects(post(stream.event('down', { frame: stream.reference.frame + 1 })),
    { code: 'STALE_OBSERVATION' });
  await stream.close();
});

test('Android direct control sends image-stream gestures and system Back once without Appium', async t => {
  const { api, id, drivers, phone, connect, run } = await nativePreview(t);
  const sent = [];
  drivers.prepareLiveInput = async (target, step, signal, recording) => {
    assert.equal(target.platform, 'android');
    signal.throwIfAborted();
    const view = step.kind === 'back' && !recording ? undefined : phone.view;
    return { view, async send() { sent.push(step); } };
  };
  const stream = await connect(api, true, true);
  const button = { action: 'tap', x: .055, y: .059 };
  for (const step of [button, tap, swipe, { action: 'back' }]) {
    const result = await run(liveStep(id, stream.reference, step));
    assert.equal(result.result.directInput, true);
    await stream.next(png);
  }
  const example = await run(liveStep(id, stream.reference, tap, { recordSkill: true }));
  assert.equal(example.result.skillStep.inApp, phone.view.app);
  assert.equal(example.result.skillStep.screen.width, phone.view.width);
  assert.deepEqual(sent.map(step => step.kind), ['tap', 'tap', 'swipe', 'back', 'tap']);
  assert.deepEqual(sent[0].point, { x: button.x, y: button.y });
  assert.equal(phone.opened, 0);
  await stream.close();
});

test('Android direct input requires an opted-in control grant and never retries an uncertain write', async t => {
  const { api, id, data, client, drivers, phone, connect, run } = await nativePreview(t);
  let writes = 0;
  drivers.prepareLiveInput = async () => ({
    view: phone.view,
    async send() { writes++; throw Error('CONNECTION_LOST'); },
  });
  const limited = client(data.issueToken('limited', scopes, [id]).token);
  const restricted = await connect(limited);
  const pending = await limited.submitRun(liveStep(id, restricted.reference));
  assert.equal((await limited.waitRun(pending.id, { intervalMs: 10 })).status, 'succeeded');
  await restricted.close();
  const checked = await connect(api, false);
  await run(liveStep(id, checked.reference));
  await checked.close();
  assert.deepEqual(phone.actions, ['tap', 'tap']);
  assert.equal(writes, 0);
  const direct = await connect();
  const request = await api.submitRun(liveStep(id, direct.reference, { action: 'back' }));
  const receipt = await api.waitRun(request.id, { intervalMs: 10 });
  assert.equal(receipt.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(writes, 1);
  assert.deepEqual(phone.actions, ['tap', 'tap']);
  assert.equal((await api.json('/api/devices/' + id)).needsReview, true);
  await direct.close();
});

async function clipboardPreview(t) {
  const env = await nativePreview(t);
  const { phone, api, path } = env;
  env.drivers.screenState = async () => ({ lock: 'unlocked', power: 'awake' });
  const commands = [];
  phone.selection = '手机上的文字 📋';
  phone.clipboard = async command => {
    commands.push(command);
    if (command.action === 'copy') return phone.selection;
  };
  const send = (body, user = api) => user.json(path + '/clipboard', { method: 'POST', body });
  return { ...env, commands, send };
}

test('An incomplete Android screen read neither stops live touch nor clears a known screen block', async t => {
  const { api, id, connect, drivers, post, send, run, touches } = await clipboardPreview(t);
  const stream = await connect(api, true, false, true);
  let error = 'OBSERVATION_INCOMPLETE: ANDROID_VISUAL_SCREENSHOT_BLANK';
  drivers.open = async () => ({ device: { snapshot: async () => { throw Error(error); } }, async close() {} });
  const diagnose = () => run({ deviceId: id, kind: 'diagnose', input: {} });
  assert.equal((await diagnose()).result.controllable, false);
  await post(stream.event('down'));
  await post(stream.event('up'));
  await assert.rejects(send(stream.clipboard('copy')), { code: 'CLIPBOARD_UNAVAILABLE' });
  error = 'DEVICE_LOCKED';
  await diagnose();
  error = 'OBSERVATION_INCOMPLETE: ANDROID_VISUAL_SCREENSHOT_BLANK';
  await diagnose();
  await assert.rejects(post(stream.event('down')), { code: 'DEVICE_LOCKED' });
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up']);
  await stream.close();
});

for (const kind of ['diagnose', 'capture']) {
  test(`Android visual ${kind} allows live touches without enabling clipboard or keyboard`, async t => {
    const { api, id, path, phone, screenshot, connect, run, post, touches, send, commands } = await clipboardPreview(t);
    const stream = await connect(api, true, false, true);
    const native = phone.view;
    phone.view = visualView({ ...native }, 'first', screenshot);
    const result = await run({ deviceId: id, kind, input: {} });
    assert.equal(result.result.visualFallback, true);
    phone.view = visualView({ ...native }, 'second', screenshot);
    await post(stream.event('down'));
    await stream.next();
    await post(stream.event('up'));
    assert.deepEqual(touches.map(event => event.phase), ['down', 'up']);
    assert.deepEqual(phone.actions, []);
    const unavailable = { code: 'CLIPBOARD_UNAVAILABLE' };
    await assert.rejects(send(stream.clipboard('copy')), unavailable);
    await assert.rejects(send(stream.clipboard('paste', 'text')), unavailable);
    await assert.rejects(api.json(path + '/keyboard', {
      method: 'POST', body: stream.clipboard('type', 'text'),
    }), unavailable);
    assert.deepEqual(commands, []);
    phone.view = { ...native, controls: [{ secret: true }] };
    const blocked = await run({ deviceId: id, kind: 'diagnose', input: {} });
    assert.equal(blocked.result.controllable, false);
    await assert.rejects(post(stream.event('down')), { code: 'SENSITIVE_OR_BLOCKED_SCREEN' });
    assert.equal(touches.length, 2);
    phone.view = native;
    await run({ deviceId: id, kind, input: {} });
    assert.deepEqual(await send(stream.clipboard('copy')), { text: phone.selection });
    await stream.close();
  });
}

test('Android clipboard requires both permissions and shares the open viewer and touch sequence', async t => {
  const { api, data, client, id, connect, post, phone, send, commands } = await clipboardPreview(t);
  const permissions = [...controlScopes, 'devices:clipboard'];
  const token = scopes => client(data.issueToken('viewer', scopes, [id]).token);
  const controlOnly = token(controlScopes);
  const restricted = await connect(controlOnly, true, false, true);
  assert.deepEqual(restricted.capabilities, [true]);
  await assert.rejects(send(restricted.clipboard('copy'), controlOnly), { status: 403 });
  await restricted.close();
  const viewer = token(permissions);
  const stream = await connect(viewer);
  assert.deepEqual(stream.capabilities, [true]); // Client opted in to touch notifications only.
  const copy = stream.clipboard('copy');
  for (const excluded of permissions) {
    await assert.rejects(send(copy, token(permissions.filter(p => p !== excluded))), { status: 403 });
  }
  const stale = { code: 'STALE_OBSERVATION' };
  await assert.rejects(send(copy, token(permissions)), stale);
  await assert.rejects(send({ ...copy, frame: 2 }, viewer), stale);
  assert.deepEqual(commands, []);
  assert.deepEqual(await send(copy, viewer), { text: phone.selection });
  await assert.rejects(send(copy, viewer), stale);
  await assert.rejects(post(stream.event('down', { sequence: copy.sequence }), viewer), stale);
  await post(stream.event('down'), viewer);
  const release = stream.event('up');
  await post(release, viewer);
  const text = '  中文\n🙂\t ';
  const paste = stream.clipboard('paste', text);
  await assert.rejects(send({ ...paste, sequence: release.sequence }, viewer), stale);
  assert.deepEqual(await send(paste, viewer), {});
  await stream.next(png);
  await assert.rejects(send(stream.clipboard('copy'), viewer), { status: 409 });
  await stream.close();
  await assert.rejects(send(stream.clipboard('copy'), viewer), stale);
  assert.deepEqual(commands, [{ action: 'copy' }, { action: 'paste', text }]);
  assert.deepEqual((await api.json('/api/runs')).items, []);
  assert.deepEqual(await readdir(data.artifactDir), []);
  assert.equal(phone.opened, 0);
});

test('Clipboard rejects malformed commands and oversized UTF-8 text before dispatch', async t => {
  const { connect, send, commands } = await clipboardPreview(t);
  const stream = await connect();
  for (const body of [stream.clipboard('cut'), stream.clipboard('copy', 'extra'), stream.clipboard('paste'),
    stream.clipboard('paste', 42), { ...stream.clipboard('copy'), sequence: 0 }]) {
    await assert.rejects(send(body), { status: 400 });
  }
  const text = '中'.repeat(87376) + 'ab'; // 262130 UTF-8 bytes
  await assert.rejects(send(stream.clipboard('paste', text + '!')), { code: 'CLIPBOARD_TOO_LARGE' });
  assert.deepEqual(commands, []);
  assert.deepEqual(await send(stream.clipboard('paste', text)), {});
  assert.equal(commands.length, 1);
  assert.equal(commands[0].text, text);
  await stream.close();
});

test('Clipboard respects the lock screen, active gestures, runs and pending action review', async t => {
  const { api, id, phone, drivers, connect, post, send, commands } = await clipboardPreview(t);
  const stream = await connect();
  drivers.screenState = async () => ({ lock: 'authentication', power: 'awake' });
  await assert.rejects(send(stream.clipboard('copy')), { code: 'DEVICE_AUTH_REQUIRED' });
  await assert.rejects(send(stream.clipboard('paste', 'locked')), { code: 'DEVICE_AUTH_REQUIRED' });
  drivers.screenState = async () => ({ lock: 'unknown', power: 'awake' });
  await assert.rejects(send(stream.clipboard('copy')), { code: 'CLIPBOARD_UNAVAILABLE' });
  drivers.screenState = async () => ({ lock: 'unlocked', power: 'asleep' });
  await assert.rejects(send(stream.clipboard('paste', 'asleep')), { code: 'DEVICE_LOCKED' });
  assert.deepEqual(commands, []);
  drivers.screenState = async () => ({ lock: 'unlocked', power: 'awake' });
  const busy = { code: 'DEVICE_BUSY' };
  const gate = Promise.withResolvers();
  phone.selection = gate.promise;
  const copying = send(stream.clipboard('copy'));
  try {
    await until(() => commands.length === 1);
    await assert.rejects(post(stream.event('down')), busy);
    await assert.rejects(send(stream.clipboard('paste', 'busy')), busy);
    await assert.rejects(api.submitRun({ deviceId: id, kind: 'capture', input: {} }), busy);
  } finally {
    gate.resolve('done');
    await copying;
  }
  await post(stream.event('down'));
  await assert.rejects(send(stream.clipboard('copy')), busy);
  phone.disconnected = true;
  await assert.rejects(post(stream.event('up')), { code: 'ACTION_OUTCOME_UNKNOWN' });
  await assert.rejects(send(stream.clipboard('paste', 'blocked')), { code: 'PENDING_ACTION_REVIEW_REQUIRED' });
  assert.deepEqual(commands, [{ action: 'copy' }]);
  await stream.close();
});

test('Workbench transfers text only for the focused live stream and keeps ordinary transfers out of renderer messages', async t => {
  const { api, id, phone, commands } = await clipboardPreview(t);
  const sent = [], writes = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  bench.livePreview(id, 'selected', false);
  await until(() => sent.length === 2);
  assert.deepEqual(sent[0], { type: 'livePreview', device: id, streamId: 'selected', nativeTouch: true, clipboard: true, keyboard: true });
  bench.live.ack('selected');
  const text = 'From desktop\n第二行 👋';
  let focused = true, reads = 0;
  const host = {
    isFocused: () => focused,
    async readText() { reads++; return text; },
    async writeText(value) { writes.push(value); },
  };
  const send = async (action, stream = 'selected') => bench.liveClipboard(id, stream, { ...displayed, action }, host);
  await assert.rejects(send('paste', 'old'), /STALE_OBSERVATION/);
  focused = false;
  await assert.rejects(send('paste'));
  assert.equal(reads, 0);
  assert.deepEqual(commands, []);
  focused = true;
  assert.equal(await send('paste'), undefined);
  assert.equal(reads, 1);
  const gestureId = randomUUID();
  for (const phase of ['down', 'up']) {
    await bench.liveTouch(id, 'selected', { ...displayed, gestureId, phase, x: tap.x, y: tap.y });
  }
  assert.equal(await send('copy'), undefined);
  assert.deepEqual(commands, [{ action: 'paste', text }, { action: 'copy' }]);
  assert.deepEqual(writes, [phone.selection]);
  const gate = Promise.withResolvers();
  phone.selection = gate.promise;
  const late = assert.rejects(send('copy'));
  try {
    await until(() => commands.length === 3);
    focused = false;
  } finally { gate.resolve('late reply'); }
  await late;
  assert.equal(writes.length, 1);
  assert.equal(sent.length, 2);
});

test('Only a successful, still focused skill paste returns the exact dispatched text to the recorder', async t => {
  const { api, id, phone, drivers, commands } = await clipboardPreview(t);
  const sent = [], writes = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  const text = '  多行\n粘贴 👋 ';
  let clipboard = text, reads = 0, focused = true, blurOnDispatch = false;
  const transfer = phone.clipboard;
  phone.clipboard = async command => {
    clipboard = 'changed after dispatch';
    if (blurOnDispatch) focused = false;
    return transfer(command);
  };
  bench.livePreview(id, 'skill', false);
  await until(() => sent.length === 2);
  bench.live.ack('skill');
  const host = {
    isFocused: () => focused,
    async readText() { reads++; return clipboard; },
    async writeText(value) { writes.push(value); },
  };
  const send = (action, recordSkill = true) =>
    bench.liveClipboard(id, 'skill', { ...displayed, action, recordSkill }, host);
  assert.deepEqual(await send('paste'), { text });
  assert.equal(reads, 1);
  assert.deepEqual(commands, [{ action: 'paste', text }]);
  assert.equal(await send('copy'), undefined);
  assert.deepEqual(writes, [phone.selection]);
  assert.equal(await send('paste', 'true'), undefined);
  blurOnDispatch = true;
  await assert.rejects(send('paste'), /CLIPBOARD_UNAVAILABLE/);
  assert.equal(commands.length, 4);
  focused = true;
  drivers.screenState = async () => ({ lock: 'authentication', power: 'awake' });
  await assert.rejects(send('paste'), /DEVICE_AUTH_REQUIRED/);
  assert.equal(commands.length, 4);
  assert.equal(sent.length, 2);
  assert.deepEqual((await api.json('/api/runs')).items, []);
});

test('Direct keyboard commands share the live lock and reach the phone without a run or desktop clipboard access', async t => {
  const { api, id, commands, drivers, path, connect } = await clipboardPreview(t);
  const stream = await connect();
  const post = body => api.json(path + '/keyboard', { method: 'POST', body });
  for (const body of [stream.clipboard('copy'), stream.clipboard('type'), { ...stream.clipboard('key'), key: 'Power' },
    { ...stream.clipboard('type', 'abc'), key: 'Enter' }]) {
    await assert.rejects(post(body), { status: 400 });
  }
  await assert.rejects(post(stream.clipboard('type', 'a\nb')), { code: 'INVALID_INPUT_TEXT' });
  await assert.rejects(post(stream.clipboard('type', '中'.repeat(101))), { code: 'INVALID_INPUT_TEXT' });
  await stream.close();
  const sent = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  bench.livePreview(id, 'typing', false);
  await until(() => sent.length === 2);
  bench.live.ack('typing');
  const host = { isFocused: () => true };
  const send = input => bench.liveKeyboard(id, 'typing', { ...displayed, ...input }, host);
  await assert.rejects(send({ action: 'copy' }), /INVALID_PARAMETER/);
  await send({ action: 'type', text: 'Abc' });
  await send({ action: 'key', key: 'Backspace' });
  await send({ action: 'type', text: '北京' });
  drivers.screenState = async () => ({ lock: 'authentication', power: 'awake' });
  await assert.rejects(send({ action: 'key', key: 'Enter' }), /DEVICE_AUTH_REQUIRED/);
  assert.deepEqual(commands, [
    { action: 'type', text: 'Abc' }, { action: 'key', key: 'Backspace' }, { action: 'type', text: '北京' },
  ]);
  assert.deepEqual((await api.json('/api/runs')).items, []);
});

test('Workbench awaits Electron clipboard operations and rechecks the target after each read', async t => {
  const { api, id, commands } = await clipboardPreview(t);
  const sent = [];
  const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
  t.after(() => bench.shutdown());
  bench.livePreview(id, 'selected', false);
  await until(() => sent.length === 2);
  bench.live.ack('selected');
  let focused = true;
  const host = {
    isFocused: () => focused,
    async readText() { throw Error('read denied'); },
    async writeText() { throw Error('write denied'); },
  };
  const send = action => bench.liveClipboard(id, 'selected', { ...displayed, action }, host);
  await assert.rejects(send('paste'), /CLIPBOARD_UNAVAILABLE/);
  await assert.rejects(send('copy'), /CLIPBOARD_UNAVAILABLE/);
  host.readText = async () => '';
  await assert.rejects(send('paste'), /CLIPBOARD_EMPTY/);
  host.readText = async () => '界'.repeat(90000);
  await assert.rejects(send('paste'), /CLIPBOARD_TOO_LARGE/);

  const unfocused = Promise.withResolvers();
  host.readText = () => unfocused.promise;
  const lostFocus = assert.rejects(send('paste'), /CLIPBOARD_UNAVAILABLE/);
  focused = false;
  unfocused.resolve('background window');
  await lostFocus;

  focused = true;
  const reading = Promise.withResolvers();
  host.readText = () => reading.promise;
  const rejectedClick = bench.liveTouch(id, 'selected', {
    ...displayed, gestureId: randomUUID(), phase: 'down', x: -1, y: 0.2,
  });
  const wrongField = assert.rejects(send('paste'), /STALE_OBSERVATION/);
  await assert.rejects(rejectedClick, /INVALID_REQUEST/);
  reading.resolve('wrong field');
  await wrongField;

  const disconnected = Promise.withResolvers();
  host.readText = () => disconnected.promise;
  const stale = assert.rejects(send('paste'), /STALE_OBSERVATION/);
  await bench.live.stop();
  disconnected.resolve('closed stream');
  await stale;
  assert.deepEqual(commands, [{ action: 'copy' }]);
});

for (const platform of ['android', 'harmony']) {
  test('native skill input on ' + platform + ' never waits for context or generates a step run', async t => {
    const { api, preferences, id, drivers, phone, touches } = await nativePreview(t, platform);
    const sent = [];
    const bench = new Workbench(event => sent.push(event), { preferences });
    t.after(() => bench.shutdown());
    bench.livePreview(id, 'skill', false);
    await until(() => sent.length === 2);
    bench.live.ack('skill');
    const gesture = () => {
      const gestureId = randomUUID();
      return phase => bench.liveTouch(id, 'skill', {
        ...displayed, gestureId, phase, x: tap.x, y: tap.y, recordSkill: phase === 'down',
      });
    };
    let samples = 0;
    const pending = Promise.withResolvers();
    drivers.touchView = async () => { samples++; return pending.promise; };
    try {
      const first = gesture();
      await first('down');
      await until(() => samples === 1);
      assert.deepEqual(await first('up'), {});
      const latencies = [];
      for (let i = 0; i < 15; i++) {
        const touch = gesture();
        const start = performance.now();
        await Promise.all([touch('down'), touch('up')]);
        latencies.push(phone.lastDown - start);
      }
      latencies.sort((a, b) => a - b);
      t.diagnostic('Workbench to simulated touch socket over local HTTP, median ' + latencies[7].toFixed(1) + ' ms');
      assert.equal(samples, 1);
      assert.deepEqual(touches.map(item => item.phase), Array(16).fill(['down', 'up']).flat());
    } finally { pending.resolve(phone.view); }
    const next = gesture();
    drivers.touchView = async () => { samples++; return phone.view; };
    await next('down');
    await until(() => samples === 2);
    const result = await next('up');
    assert.deepEqual(result.skillContext, { inApp: phone.view.app,
      screen: { width: 1080, height: 1920, rotation: 0, anchors: [] } });
    assert.equal(phone.opened, 0);
    assert.deepEqual((await api.json('/api/runs')).items, []);
  });

  test('Workbench streams native taps and moves and records each completed gesture once on ' + platform, async t => {
    const { api, id, phone, touches, stopped } = await nativePreview(t, platform);
    const sent = [];
    const bench = new Workbench(event => sent.push(event), { api, preferences: {} });
    t.after(() => bench.shutdown());
    const { id: conversationId } = await api.json('/api/conversations', { method: 'POST', body: { deviceId: id } });
    const path = '/api/conversations/' + conversationId;
    const response = await api.request(path);
    await response.json();
    const revision = response.headers.get('etag');
    bench.livePreview(id, 'selected', false);
    await until(() => sent.length === 2);
    assert.deepEqual(sent, [
      { type: 'livePreview', device: id, streamId: 'selected', nativeTouch: true },
      { type: 'livePreview', device: id, streamId: 'selected', ...key },
    ]);
    bench.live.ack('selected');
    let gestureId = randomUUID();
    const touch = (phase, x = tap.x, y = tap.y) => bench.liveTouch(id, 'selected', {
      ...displayed, gestureId, phase, x, y, conversationId, revision,
    });
    assert.throws(() => bench.liveTouch(id, 'previous', displayed), /STALE_OBSERVATION/);
    await touch('down');
    assert.deepEqual(touches, [{ phase: 'down', x: tap.x, y: tap.y }]);
    const tapped = await touch('up');
    assert.equal(tapped.recorded, true);
    assert.equal(tapped.chatId, conversationId);
    assert.notEqual(tapped.revision, revision);
    // Renderer may not have received the new revision before the next DOWN.
    gestureId = randomUUID();
    await touch('down', swipe.fromX, swipe.fromY);
    const [, , , swiped] = await Promise.all([
      touch('move', 0.5, 0.7), touch('move', 0.5, 0.6), touch('move', 0.5, 0.4), touch('up', swipe.toX, swipe.toY),
    ]);
    assert.equal(swiped.recorded, true);
    assert.notEqual(swiped.revision, tapped.revision);
    assert.deepEqual(touches.slice(1), [
      { phase: 'up', x: tap.x, y: tap.y },
      { phase: 'down', x: swipe.fromX, y: swipe.fromY },
      { phase: 'move', x: 0.5, y: 0.7 },
      { phase: 'move', x: 0.5, y: 0.4 },
      { phase: 'up', x: swipe.toX, y: swipe.toY },
    ]);
    gestureId = randomUUID();
    await touch('down');
    await touch('cancel');
    assert.equal(touches.at(-1).phase, 'cancel');
    const recording = await api.json(path + '/recording');
    const { guideRequest } = await import('../../dist/guides/evidence.js');
    assert.equal(guideRequest('Learn gestures', recording).recording.platform, platform);
    const { steps } = recording;
    const { durationMs } = steps[1];
    assert.ok(Number.isInteger(durationMs) && durationMs > 0 && durationMs <= 10000);
    const screen = { width: 1080, height: 1920, rotation: 0, anchors: [] };
    assert.deepEqual(steps, [
      { ...tap, inApp: phone.view.app, screen },
      { ...swipe, durationMs, inApp: phone.view.app, screen },
    ]);
    assert.equal(phone.opened, 0);
    assert.deepEqual((await api.json('/api/runs')).items, []);
    assert.equal(stopped.length, 0);
    gestureId = randomUUID();
    await touch('down');
    await bench.livePreview('', 'selected', false);
    await until(() => stopped.length === 1);
    assert.equal(touches.at(-1).phase, 'cancel');
    assert.equal((await api.json('/api/devices/' + id)).needsReview, false);
  });
}

test('Native control requires opt-in, a video source, permission and the exact device, stream and token', async t => {
  const { api, id, data, drivers, target, client, connect, post, touches, started, stopped } = await nativePreview(t);
  const other = { ...target, id: 'another-phone' };
  drivers.discover = async platform => platform === target.platform ? [target, other] : [];
  const devices = (await api.json('/api/devices?refresh=true')).items;
  const second = devices.find(device => device.id !== id).id;
  const readonly = client(data.issueToken('viewer', scopes, [id]).token);
  const token = data.issueToken('viewer', controlScopes, [id, second]);
  const viewer = client(token.token);
  const sibling = client(data.issueToken('viewer', controlScopes, [id]).token);
  for (const [user, optIn, images, status] of [
    [viewer, false, false, 409], [viewer, true, true, 409], [readonly, true, false, 403],
  ]) {
    const disabled = await connect(user, optIn, images);
    assert.deepEqual(disabled.capabilities, []);
    assert.equal(started.at(-1).bind, undefined);
    await assert.rejects(post(disabled.event('down'), user), { status });
    await disabled.close();
  }
  const old = await connect(viewer);
  const obsolete = old.event('down');
  await old.close();
  const stream = await connect(viewer);
  assert.deepEqual(stream.capabilities, [true]);
  const down = stream.event('down');
  const stale = { code: 'STALE_OBSERVATION' };
  await assert.rejects(post(obsolete, viewer), stale);
  await assert.rejects(post(down, sibling), stale);
  await assert.rejects(post(down, viewer, second), stale);
  await assert.rejects(post(down, sibling, second), { status: 404 });
  await assert.rejects(post({ ...down, conversationId: randomUUID() }, viewer), { status: 403 });
  await assert.rejects(post({ ...down, frame: 2 }, viewer), stale);
  assert.deepEqual(touches, []);
  await post(down, viewer);
  data.revokeToken(token.id);
  await assert.rejects(post(stream.event('up'), viewer), { status: 401 });
  started.at(-1).emit(delta);
  await until(() => stopped.length === started.length);
  await stream.close();
  assert.deepEqual(touches.map(event => event.phase), ['down', 'cancel']);
});

test('Native touch rejects malformed and out-of-order events and cancels on a geometry change', async t => {
  const { connect, post, touches } = await nativePreview(t);
  const stream = await connect();
  for (const fields of [{ x: -0.1 }, { y: 2 }, { gestureId: 'bad' }, { sequence: 0 }, { height: 0 },
    { phase: 'tap' }, { phase: 'up', conversationId: randomUUID() }, { conversationETag: '"old"' }]) {
    await assert.rejects(post(stream.event('down', fields)), { status: 400 });
  }
  const stale = { code: 'STALE_OBSERVATION' };
  await assert.rejects(post(stream.event('move')), stale);
  const first = stream.event('down');
  await post(first);
  await assert.rejects(post(first), stale);
  await assert.rejects(post(stream.event('move', { gestureId: randomUUID() })), stale);
  const skipped = stream.event('move');
  await post(stream.event('move', { x: 0.8 }));
  await assert.rejects(post(skipped), stale);
  await assert.rejects(post(stream.event('up', { width: 960, height: 540 })), stale);
  await assert.rejects(post(stream.event('up')), stale);
  assert.deepEqual(touches, [
    { phase: 'down', x: tap.x, y: tap.y },
    { phase: 'move', x: 0.8, y: tap.y },
    { phase: 'cancel', x: 0.8, y: tap.y },
  ]);
  await stream.close();
});

test('Native contact holds the physical lock, rejects competing gestures and excludes runs in both directions', async t => {
  const { withDevice } = await import('../../dist/devices/session.js');
  const { api, id, target, phone, connect, post, touches } = await nativePreview(t);
  const stream = await connect();
  const busy = { code: 'DEVICE_BUSY' };
  await withDevice(target, randomUUID(), async () => {
    await assert.rejects(post(stream.event('down')), busy);
  });
  const first = stream.event('down');
  await post(first);
  await assert.rejects(withDevice(target, randomUUID(), async () => {}), /DEVICE_BUSY/);
  const instance = (await api.request('/healthz')).headers.get('X-OMU-Instance');
  await assert.rejects(api.request('/api/local/stop-if-idle', {
    method: 'POST', headers: { 'X-OMU-Instance': instance },
  }), { status: 409, code: 'SERVICE_BUSY' });
  const capture = { deviceId: id, kind: 'capture', input: {} };
  await assert.rejects(api.submitRun(capture), busy);
  await assert.rejects(api.submitRun({ ...capture, onBusy: 'queue', startWithinMs: 5000 }), busy);
  await assert.rejects(post(stream.event('down')), busy);
  await post(stream.event('cancel', { gestureId: first.gestureId }));
  const gate = Promise.withResolvers();
  let closing = false;
  phone.beforeClose = () => { closing = true; return gate.promise; };
  const diagnostic = await api.submitRun({ deviceId: id, kind: 'diagnose', input: {} });
  try {
    await until(() => closing);
    await assert.rejects(post(stream.event('down')), busy);
  } finally { gate.resolve(); }
  assert.equal((await api.waitRun(diagnostic.id, { intervalMs: 10 })).status, 'succeeded');
  await post(stream.event('down'));
  await post(stream.event('up'));
  assert.deepEqual(touches.map(event => event.phase), ['down', 'cancel', 'down', 'up']);
  await stream.close();
});

test('Old frames cannot start new contacts but can release one, and image fallback cancels touch before step control', async t => {
  const { connect, post, touches, id, run, phone } = await nativePreview(t, 'harmony');
  const stream = await connect();
  await post(stream.event('down'));
  for (let i = 0; i < 64; i++) await stream.next();
  await post(stream.event('cancel', { frame: 1 }));
  await assert.rejects(post(stream.event('down', { frame: 1 })), { code: 'STALE_OBSERVATION' });
  await post(stream.event('down'));
  await stream.next(png);
  assert.deepEqual(stream.capabilities, [true, false]);
  assert.deepEqual(touches.map(event => event.phase), ['down', 'cancel', 'down', 'cancel']);
  await assert.rejects(post(stream.event('down')), { code: 'NATIVE_TOUCH_UNAVAILABLE' });
  await run(liveStep(id, stream.reference));
  assert.deepEqual(phone.actions, ['tap']);
  await stream.close();
});

test('A lost native release leaves one pending action and prevents further touch or step dispatch', async t => {
  const { api, id, connect, post, phone, touches } = await nativePreview(t);
  const stream = await connect();
  await post(stream.event('down'));
  phone.disconnected = true;
  await assert.rejects(post(stream.event('up')), { code: 'ACTION_OUTCOME_UNKNOWN' });
  const pending = (await api.json('/api/devices/' + id + '/pending-actions')).items;
  assert.deepEqual(pending.map(entry => entry.action), ['touch']);
  const blocked = { code: 'PENDING_ACTION_REVIEW_REQUIRED' };
  await assert.rejects(post(stream.event('down')), blocked);
  await assert.rejects(api.submitRun(liveStep(id, stream.reference)), blocked);
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up', 'cancel']);
  assert.equal(phone.opened, 0);
  await stream.close();
});

test('A locked capture blocks native input until a fresh unlocked capture clears it', async t => {
  const { id, drivers, phone, connect, post, touches, run } = await nativePreview(t);
  const open = drivers.open;
  drivers.open = async (...args) => {
    const session = await open(...args);
    session.device.isLocked = async () => phone.locked;
    return { ...session, rebind: undefined };
  };
  const stream = await connect();
  const capture = () => run({ deviceId: id, kind: 'capture', input: {} });
  phone.locked = true;
  assert.equal((await capture()).result.blockedReason, 'DEVICE_LOCKED');
  phone.locked = false;
  await assert.rejects(post(stream.event('down')), { code: 'DEVICE_LOCKED' });
  assert.deepEqual(touches, []);
  assert.equal((await capture()).result.blockedReason, undefined);
  await post(stream.event('down'));
  await post(stream.event('up'));
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up']);
  await stream.close();
});

test('manual recording discards context that first arrives during release or after movement', async t => {
  const { api, id, drivers, phone, connect, post, touches } = await nativePreview(t);
  const stream = await connect();
  const { id: conversationId } = await api.json('/api/conversations', { method: 'POST', body: { deviceId: id } });
  for (const moved of [false, true]) {
    const sample = Promise.withResolvers(), release = Promise.withResolvers();
    drivers.touchView = () => sample.promise;
    phone.pendingRelease = release.promise;
    await post(stream.event('down', { conversationId }));
    if (moved) await post(stream.event('move', { y: 0.2 }));
    const up = post(stream.event('up', moved ? { y: 0.1 } : {}));
    try {
      if (!moved) await until(() => touches.at(-1)?.phase === 'up');
      sample.resolve({ ...phone.view, app: 'destination.app' });
    } finally {
      release.resolve();
    }
    assert.deepEqual(await up, { recordingError: 'TOUCH_RECORDING_UNAVAILABLE' });
  }
  assert.deepEqual(touches.map(item => item.phase), ['down', 'up', 'down', 'move', 'up']);
  await assert.rejects(api.json('/api/conversations/' + conversationId + '/recording'), { code: 'RECORDING_NOT_FOUND' });
  await stream.close();
});

test('A stale conversation or an unrecordable path never results in a second or invented native gesture', async t => {
  const { api, id, connect, post, touches } = await nativePreview(t);
  const stream = await connect();
  const created = await api.request('/api/conversations', { method: 'POST', body: { deviceId: id } });
  const { id: conversationId } = await created.json();
  const conversationETag = created.headers.get('etag');
  const path = '/api/conversations/' + conversationId;
  await post(stream.event('down', { conversationId, conversationETag }));
  await api.json(path, {
    method: 'PATCH', headers: { 'If-Match': conversationETag }, body: { title: 'Changed while dragging' },
  });
  assert.deepEqual(await post(stream.event('up', { y: 0.1 })), { recordingError: 'PRECONDITION_FAILED' });
  await assert.rejects(post(stream.event('down', { conversationId, conversationETag })), { status: 412 });
  // A drag that returns to its start cannot be reproduced as a straight swipe or a tap.
  await post(stream.event('down', { conversationId }));
  await post(stream.event('move', { y: 0.1 }));
  assert.deepEqual(await post(stream.event('up')), { recordingError: 'TOUCH_RECORDING_UNAVAILABLE' });
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up', 'down', 'move', 'up']);
  await assert.rejects(api.json(path + '/recording'), { code: 'RECORDING_NOT_FOUND' });
  assert.deepEqual((await api.json('/api/runs')).items, []);
  await stream.close();
});

test('HarmonyOS holds the physical lock until a queued native release reaches the socket', async t => {
  const { withDevice } = await import('../../dist/devices/session.js');
  const { api, id, target, connect, post, phone, touches } = await nativePreview(t, 'harmony');
  const stream = await connect();
  for (const phase of ['up', 'cancel']) {
    await post(stream.event('down'));
    const gate = Promise.withResolvers();
    phone.pendingRelease = gate.promise;
    const released = post(stream.event(phase));
    try {
      await until(() => touches.at(-1)?.phase === phase);
      await assert.rejects(post(stream.event('cancel')), { code: 'STALE_OBSERVATION' });
      await assert.rejects(withDevice(target, randomUUID(), async () => {}), /DEVICE_BUSY/);
      await assert.rejects(api.submitRun({ deviceId: id, kind: 'capture', input: {} }), { code: 'DEVICE_BUSY' });
    } finally {
      gate.resolve();
      await released;
    }
    await withDevice(target, randomUUID(), async () => {});
  }
  assert.deepEqual(touches.map(event => event.phase), ['down', 'up', 'down', 'cancel']);
  await stream.close();
});
