import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiClient } from '../../dist/api/client.js';
import { createApiServer } from '../../dist/api/server.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { recordingPackets } from '../helpers/recording-packets.mjs';
import { platformRecording } from '../../dist/service/devices/platform-recording.js';

const phone = { id: 'fixture', platform: 'android', model: 'Mock', connection: 'usb', available: true };
const permissions = ['artifacts:read', 'runs:read', 'runs:submit', 'devices:read', 'conversations:write'];
async function setup(t, limits, platform = 'android') {
  const directory = await mkdtemp(join(tmpdir(), 'omu-screen-recording-'));
  const original = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = directory;
  const calls = [];
  const drivers = {
    async discover(name) { return platform === name ? [{ ...phone, platform }] : []; },
    async status(platform) { return { platform, available: true }; },
    async screenState() { return { lock: 'unlocked', power: 'awake' }; },
    async *recordScreen(target, signal, audio) {
      calls.push({ id: target.id, audio });
      yield* recordingPackets(audio);
      await sleep(15000, undefined, { signal });
    },
    async open() { throw Error('UNEXPECTED_APPIUM_SESSION'); },
    async close() {},
  };
  const token = randomUUID();
  const start = () => createApiServer({ directory, bootstrapToken: token, port: 0, drivers, limits });
  let service = await start();
  const client = (key = token) => new ApiClient({ baseURL: service.url, token: key });
  const data = new ApiData(directory);
  t.after(async () => {
    await service.close();
    data.close();
    if (original === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = original;
    await rm(directory, { force: true, recursive: true });
  });
  const api = client();
  const deviceId = (await api.json('/api/devices')).items[0].id;
  const member = (subject, access = permissions, devices = [deviceId]) => {
    const key = data.issueToken(subject, access, devices);
    return { api: client(key.token), revoke: () => data.revokeToken(key.id) };
  };
  return {
    drivers, calls, data, api, member, deviceId,
    restart: async prepare => { await service.close(); await prepare?.(); service = await start(); return client(); },
  };
}

async function until(api, id, status) {
  const signal = AbortSignal.timeout(10000);
  for (;;) {
    const item = await api.getRecording(id, signal);
    if (item.status === status) return item;
    assert.ok(!['completed', 'failed'].includes(item.status), JSON.stringify(item));
    await sleep(15, undefined, { signal });
  }
}

const control = (id, label, y = 95, clickable = false) => ({
  id, labels: [label], role: clickable ? 'Button' : 'Text', bounds: { x: 20, y, width: 60, height: 10 },
  enabled: true, editable: false, secret: false, focused: false, clickable,
});
function player(drivers, controls, perform = () => assert.fail('unexpected playback action')) {
  const state = { opened: 0, closed: 0 };
  drivers.open = async (_target, dispatch) => {
    state.opened++;
    return {
      device: {
        snapshot: async () => ({ app: 'com.tencent.mm', window: 'player', windowIdentity: 'current',
          width: 100, height: 200, rotation: 0, controls: controls() }),
        perform: step => dispatch(step.kind, async () => perform(step)),
      },
      async close() { state.closed++; },
    };
  };
  return state;
}

test('automatic playback owns a separate lease, advances once and saves two distinct videos', async t => {
  const { api, deviceId, calls, drivers } = await setup(t);
  let title = 'First', end = false;
  const actions = [];
  const state = player(drivers, () => [
    control('video_title', title), control('timer', (end ? '00:20' : '00:00') + ' / 00:20'),
    control('next', '下一条视频', 150, true),
  ], step => {
    actions.push(step.selector.id);
    title = 'Second';
    end = false;
  });
  const chat = async message => {
    const { id } = await api.submitRun({ deviceId, kind: 'chat', input: { message } });
    return api.waitRun(id, { signal: AbortSignal.timeout(5000), intervalMs: 20 });
  };
  const run = await chat('静音连续录制2条视频');
  assert.equal(run.status, 'succeeded', run.reason);
  const { id } = run.result.screenRecording;
  assert.equal((await chat('录屏状态')).result.screenRecording.id, id);
  await assert.rejects(api.submitRun({ deviceId, kind: 'capture', input: {} }), { code: 'RECORDING_BUSY' });
  end = true;
  for (let i = 0; i < 100 && calls.length !== 2; i++) await sleep(50);
  assert.equal(calls.length, 2);
  const partial = await api.getRecording(id);
  assert.equal(partial.parts.length, 1);
  assert.equal(partial.completedVideos, 1);
  const first = await api.request(partial.parts[0].downloadUrl);
  assert.equal((await first.arrayBuffer()).byteLength, partial.parts[0].sizeBytes);
  end = true;
  const done = await until(api, id, 'completed');
  assert.equal(done.stopReason, 'videoEnded');
  assert.equal(done.completedVideos, 2);
  assert.deepEqual(actions, ['next']);
  assert.deepEqual(done.parts.map(p => p.index), [1, 2]);
  assert.deepEqual(state, { opened: 1, closed: 1 });
  await assert.rejects(api.downloadRecording(id), { code: 'RECORDING_PART_REQUIRED' });
  const second = await api.downloadRecording(id, { part: 2 });
  assert.equal((await second.arrayBuffer()).byteLength, done.parts[1].sizeBytes);
});

test('auto mode keeps the playable prefix and reports an unverified ending at the deadline', async t => {
  const { api, deviceId, drivers } = await setup(t);
  player(drivers, () => [control('timer', '00:05 / 00:20')]);
  const input = { deviceId, durationSeconds: 1, mode: 'video', fromStart: false };
  await assert.rejects(api.startRecording({ ...input, reconnectAttempts: 2 }), { code: 'INVALID_RECORDING_OPTIONS' });
  await assert.rejects(api.submitRun({ deviceId, kind: 'chat', input: {
    message: '录制当前视频', constraints: { mode: 'observe' },
  } }), { code: 'ACTION_NOT_AUTHORIZED' });
  const { id } = await api.startRecording(input);
  const failed = await until(api, id, 'failed');
  assert.equal(failed.stopReason, 'duration');
  assert.equal(failed.reason, 'RECORDING_END_UNVERIFIED');
  assert.equal(failed.completedVideos, 0);
  assert.equal(failed.parts.length, 1);
  const res = await api.request(failed.parts[0].downloadUrl);
  assert.equal((await res.arrayBuffer()).byteLength, failed.parts[0].sizeBytes);
});

const live = name => [control('host_name', name, 8), control('live_status', '直播中', 12)];

test('live segments stay downloadable through reconnect and two confirmed end observations', async t => {
  const { api, deviceId, drivers, restart, member } = await setup(t);
  let ended = false, attempts = 0;
  const state = player(drivers, () => ended ? [control('ended', '主播已下播')] : live('Test host'));
  drivers.recordScreen = async function* (_, signal) {
    ++attempts;
    const [config, frame] = recordingPackets(false);
    yield config;
    yield frame;
    if (attempts === 1) {
      yield { ...frame, ptsUs: frame.ptsUs + 10000000 };
      throw Error('RECORDING_DISCONNECTED');
    }
    await sleep(15000, undefined, { signal });
  };
  const input = { deviceId, durationSeconds: 90, mode: 'live', audio: false, segmentSeconds: 10 };
  const key = { idempotencyKey: randomUUID() };
  const { id } = await api.startRecording(input, key);
  const partial = await until(api, id, 'reconnecting');
  assert.equal(partial.parts.length, 2);
  assert.equal(partial.reconnects, 1);
  await assert.rejects(api.startRecording({ ...input, segmentSeconds: 12 }, key), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(member('stranger').api.downloadRecording(id, { part: 1 }), { status: 404 });
  await assert.rejects(api.downloadRecording(id, { part: 3 }), { status: 404 });
  await until(api, id, 'recording');
  ended = true;
  const done = await until(api, id, 'completed');
  assert.equal(done.parts.length, 3);
  assert.equal(done.stopReason, 'liveEnded');
  assert.equal(done.sizeBytes, done.parts.reduce((n, part) => n + part.sizeBytes, 0));
  assert.deepEqual(state, { opened: 2, closed: 2 });
  const again = await restart();
  assert.deepEqual(await again.getRecording(id), done);
  for (const part of done.parts) {
    const bytes = Buffer.from(await (await again.downloadRecording(id, { part: part.index })).arrayBuffer());
    assert.equal(bytes.length, part.sizeBytes);
    assert.ok(bytes.includes('avc1') && bytes.includes('mdat'));
  }
});

test('live reconnect refuses another room, retains prior files and never starts another stream', async t => {
  const { api, deviceId, drivers } = await setup(t);
  let host = 'A', captures = 0;
  player(drivers, () => live(host));
  drivers.recordScreen = async function* () {
    captures++;
    yield* recordingPackets();
    host = 'B';
    throw Error('RECORDING_DISCONNECTED');
  };
  const { id } = await api.startRecording({ deviceId, durationSeconds: 60, mode: 'live' });
  const failed = await until(api, id, 'failed');
  assert.equal(failed.reason, 'RECORDING_RECONNECT_UNVERIFIED');
  assert.equal(failed.parts.length, 1);
  assert.equal(captures, 1);
});

test('manual stop through chat interrupts a reconnect delay and preserves sealed parts', async t => {
  const { api, deviceId, drivers } = await setup(t);
  player(drivers, () => live('A'));
  drivers.recordScreen = async function* () {
    yield* recordingPackets(false);
    throw Error('RECORDING_DISCONNECTED');
  };
  const { id } = await api.startRecording({ deviceId, durationSeconds: 60, mode: 'live', audio: false });
  await until(api, id, 'reconnecting');
  drivers.discover = async () => [];
  const offline = await api.json('/api/devices?refresh=true');
  assert.equal(offline.items[0].state, 'offline');
  const submitted = await api.submitRun({ deviceId, kind: 'chat', input: { message: '停止录屏' } });
  const done = await api.waitRun(submitted.id, { signal: AbortSignal.timeout(5000), intervalMs: 20 });
  assert.equal(done.status, 'succeeded', done.reason);
  assert.equal(done.result.screenRecording.stopReason, 'manual');
  assert.equal(done.result.screenRecording.parts.length, 1);
});

test('a failed WDA cleanup leaves the finalized MP4 available and reports the cleanup error', async t => {
  const { api, deviceId, drivers } = await setup(t, undefined, 'ios');
  drivers.open = async () => ({ device: {}, async close() { throw Error('offline'); } });
  const { id } = await api.startRecording({ deviceId, durationSeconds: 20 });
  await until(api, id, 'recording');
  const saved = await api.stopRecording(id);
  assert.equal(saved.status, 'completed', saved.reason);
  assert.equal(saved.cleanupError, 'DEVICE_SESSION_CLOSE_FAILED');
  const file = await api.downloadRecording(id);
  assert.equal((await file.arrayBuffer()).byteLength, saved.sizeBytes);
});

for (const platform of ['harmony', 'ios']) {
  test(platform + ' video-only service route defaults to silent and releases the player session', async t => {
    const { api, deviceId, drivers } = await setup(t, undefined, platform);
    const state = player(drivers, () => []);
    const [config, key] = recordingPackets(false);
    drivers.recordScreen = (target, signal, audio) => {
      assert.equal(target.platform, platform);
      assert.equal(audio, false);
      assert.equal(state.opened, platform === 'ios' ? 1 : 0);
      if (platform === 'ios' && !process.env.OMU_FFMPEG_PATH) {
        return (async function* () { yield config; yield key; await sleep(15000, undefined, { signal }); })();
      }
      return platformRecording(target, signal, async function* (active) {
        if (platform === 'ios') {
          const { default: sharp } = await import('sharp');
          const data = await sharp({ create: { width: 80, height: 100, channels: 3, background: 'blue' } }).jpeg().toBuffer();
          for (let i = 0; i < 10; i++) yield { format: 'jpeg', data };
        } else {
          yield { format: 'h264', keyFrame: true, data: Buffer.concat([config.data, key.data]) };
        }
        await sleep(15000, undefined, { signal: active });
      });
    };
    const input = { deviceId, durationSeconds: 20 };
    await assert.rejects(api.startRecording({ ...input, audio: true }), { code: 'RECORDING_AUDIO_UNAVAILABLE' });
    const { id } = await api.startRecording(input);
    await until(api, id, 'recording');
    const item = await api.stopRecording(id);
    assert.equal(item.status, 'completed', item.reason);
    assert.equal(item.audio, false);
    assert.equal(state.opened, state.closed);
    const bytes = Buffer.from(await (await api.downloadRecording(id)).arrayBuffer());
    assert.ok(bytes.includes('avc1') && !bytes.includes('mp4a'));
  });
}

test('silent fallback is explicit and repeated submissions return the same recording', async t => {
  const { api, deviceId, drivers } = await setup(t);
  const calls = [];
  drivers.recordScreen = async function* (_, signal, audio) {
    calls.push(audio);
    if (audio) throw Error('RECORDING_AUDIO_UNAVAILABLE');
    yield* recordingPackets(false);
    await sleep(15000, undefined, { signal });
  };
  const input = { deviceId, audio: true, durationSeconds: 1, allowSilent: true };
  const key = { idempotencyKey: randomUUID() };
  const first = await api.startRecording(input, key);
  const item = await until(api, first.id, 'completed');
  assert.equal(item.audioFallback, 'RECORDING_AUDIO_UNAVAILABLE');
  assert.equal(item.audio, false);
  assert.equal((await api.startRecording(input, key)).id, first.id);
  assert.deepEqual(calls, [true, false]);
});

test('no duration video preserves the raw part when the player cannot be verified', async t => {
  const { api, deviceId, drivers } = await setup(t);
  player(drivers, () => []);
  const { id } = await api.startRecording({ deviceId, mode: 'video', audio: false, detectLoop: true });
  const item = await until(api, id, 'failed');
  assert.equal(item.reason, 'RECORDING_VIDEO_UNVERIFIED');
  assert.equal(item.completedVideos, 0);
  assert.equal(item.parts.length, 1);
  const file = await api.downloadRecording(id, { part: 1 });
  assert.equal((await file.arrayBuffer()).byteLength, item.parts[0].sizeBytes);
});

test('timed screen recording starts once, finalizes an MP4 and survives API restart', async t => {
  const { api, deviceId, calls, restart } = await setup(t);
  const input = { deviceId, durationSeconds: 1 };
  const options = { idempotencyKey: randomUUID() };
  const [a, b] = await Promise.all([api.startRecording(input, options), api.startRecording(input, options)]);
  assert.equal(a.id, b.id);
  await assert.rejects(api.startRecording({ ...input, audio: false }, options), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(api.startRecording(input), { code: 'RECORDING_BUSY' });
  await assert.rejects(api.downloadRecording(a.id), { code: 'RECORDING_NOT_READY' });
  const item = await until(api, a.id, 'completed');
  assert.deepEqual(calls, [{ id: phone.id, audio: true }]);
  assert.ok(item.durationMs >= 950, JSON.stringify(item));
  assert.ok(item.sizeBytes > 100 && item.expiresAt > item.endedAt);
  const again = await restart();
  assert.deepEqual(await again.startRecording(input, options), item);
  const file = await again.downloadRecording(a.id);
  assert.equal(file.headers.get('Cache-Control'), 'no-store');
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.length, item.sizeBytes);
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert.ok(bytes.includes('avc1') && bytes.includes('mp4a') && bytes.includes('mdat'));
});

test('chat current screen, status, list and stop are model-free and never open Appium', async t => {
  const { api, deviceId, calls, drivers } = await setup(t);
  drivers.status = async platform => ({ platform, available: false, code: 'APPIUM_UNREACHABLE' });
  const chat = async message => {
    const { id } = await api.submitRun({ deviceId, kind: 'chat', input: { message } });
    const run = await api.waitRun(id, { signal: AbortSignal.timeout(5000), intervalMs: 10 });
    assert.equal(run.status, 'succeeded', run.reason);
    assert.equal(run.result.modelCalls, 0);
    return run.result;
  };
  const result = await chat('请帮我静音录制当前屏幕，持续 2 分钟');
  assert.match(result.answer, /已开始录屏/);
  const { id } = result.screenRecording;
  assert.equal(result.screenRecording.durationSeconds, 120);
  await assert.rejects(api.submitRun({ deviceId, kind: 'chat', input: { message: '录屏5秒' } }),
    { code: 'RECORDING_BUSY' });
  assert.equal((await chat('录屏状态')).screenRecording.id, id);
  assert.equal((await chat('录屏列表')).screenRecordings[0].id, id);
  const done = (await chat('停止录屏')).screenRecording;
  assert.equal(done.status, 'completed');
  assert.deepEqual(await api.stopRecording(id), done);
  assert.equal((await api.listRecordings(deviceId)).items.length, 1);
  const bytes = Buffer.from(await (await api.downloadRecording(id)).arrayBuffer());
  assert.ok(bytes.includes('avc1') && !bytes.includes('mp4a'));
  assert.deepEqual(calls, [{ id: phone.id, audio: false }]);
  await assert.rejects(api.submitRun({ deviceId, kind: 'chat', input: { message: '录屏5小时' } }),
    { code: 'INVALID_RECORDING_OPTIONS' });
});

test('scope, ownership, device exclusivity and live revocation cover both recordings and chat', async t => {
  const { api, member, deviceId, data } = await setup(t);
  const owner = member('owner'), other = member('other'), restricted = member('owner', ['runs:submit', 'conversations:write']);
  const wrong = member('owner', permissions, [randomUUID()]);
  const input = { deviceId, durationSeconds: 10 };
  await assert.rejects(restricted.api.startRecording(input), { status: 403 });
  await assert.rejects(restricted.api.submitRun({ deviceId, kind: 'chat', input: { message: '录屏2秒' } }), { status: 403 });
  const { id } = await owner.api.startRecording(input);
  await until(api, id, 'recording');
  await assert.rejects(wrong.api.getRecording(id), { status: 404 });
  await assert.rejects(other.api.getRecording(id), { status: 404 });
  await assert.rejects(other.api.stopRecording(id), { status: 404 });
  await assert.rejects(other.api.downloadRecording(id), { status: 404 });
  await assert.rejects(other.api.submitRun({ deviceId, kind: 'capture', input: {} }), { status: 409 });
  assert.deepEqual((await other.api.listRecordings(deviceId)).items, []);
  owner.revoke();
  assert.equal((await until(api, id, 'failed')).reason, 'UNAUTHORIZED');
  assert.deepEqual(await readdir(data.artifactDir), []);
});

test('failed audio, lock, disconnect and cancellation never publish an incomplete file', async t => {
  const { api, drivers, deviceId, data } = await setup(t);
  const input = { deviceId, durationSeconds: 5 };
  const chat = message => api.submitRun({ deviceId, kind: 'chat', input: { message } });
  drivers.recordScreen = async function* () { throw Error('RECORDING_AUDIO_UNAVAILABLE'); };
  const run = await api.waitRun((await chat('录制当前直播5秒')).id, { signal: AbortSignal.timeout(5000), intervalMs: 10 });
  assert.equal(run.status, 'failed');
  assert.equal(run.reason, 'RECORDING_AUDIO_UNAVAILABLE');
  assert.match(run.result.answer, /静音录屏 5 秒/);
  assert.equal(run.result.screenRecording.status, 'failed');
  drivers.recordScreen = async function* () { yield* recordingPackets(); };
  const disconnected = await api.startRecording(input);
  assert.equal((await until(api, disconnected.id, 'failed')).reason, 'RECORDING_DISCONNECTED');
  drivers.recordScreen = async function* (_, signal) { await sleep(15000, undefined, { signal }); };
  const pending = await chat('录屏5秒');
  for (let i = 0; i < 100 && (await api.listRecordings(deviceId)).items.length < 3; i++) await sleep(15);
  const started = (await api.listRecordings(deviceId)).items[0];
  assert.equal(started.status, 'starting');
  await api.cancelRun(pending.id);
  assert.equal((await until(api, started.id, 'failed')).reason, 'RECORDING_CANCELLED');
  await api.waitRun(pending.id, { signal: AbortSignal.timeout(5000), intervalMs: 10 });
  drivers.screenState = async () => ({ power: 'awake', lock: 'authentication' });
  const locked = await api.startRecording(input);
  assert.equal((await until(api, locked.id, 'failed')).reason, 'DEVICE_AUTH_REQUIRED');
  assert.deepEqual(await readdir(data.artifactDir), []);
});

test('expired, interrupted and orphaned video files are retired without affecting unrelated artifacts', async t => {
  const { api, deviceId, restart, data } = await setup(t, { screenshotRetentionMs: 200 });
  const input = { deviceId, durationSeconds: 60 };
  const first = await api.startRecording(input);
  await until(api, first.id, 'recording');
  const done = await api.stopRecording(first.id);
  const next = await api.startRecording(input);
  await until(api, next.id, 'recording');
  const again = await restart(async () => {
    await sleep(220);
    await writeFile(join(data.artifactDir, randomUUID() + '.mp4.tmp'), 'partial');
    await writeFile(join(data.artifactDir, 'other.mp4'), 'keep');
  });
  await assert.rejects(again.downloadRecording(done.id), { status: 410 });
  assert.equal((await again.getRecording(next.id)).reason, 'RECORDING_INTERRUPTED');
  assert.deepEqual(await readdir(data.artifactDir), ['other.mp4']);
});
