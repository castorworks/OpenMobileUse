import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { ApiClient } from '../../dist/api/client.js';
import { matchOperation, operationBody, operationParameters } from '../../dist/api/contract.js';
import { videoCommand } from '../../dist/cli/video.js';

const deviceId = '85209b85-14c4-4393-aa5f-76c5639e6c67';
const id = '3dc60933-6bfd-44c4-8b0a-3686f2347e28';
const token = 'test-video';
const exec = promisify(execFile);
const started = { id, deviceId, status: 'recording', durationSeconds: 120, audio: true, createdAt: new Date().toISOString() };

test('video CLI and task flags preserve recording IDs, options, streaming and exclusive downloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, '录屏 sample.mp4');
  const requests = [];
  const bytes = Buffer.alloc(256 * 1024, 0xf3);
  let kind, taskMode = false, polls = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ path: req.method + ' ' + req.url, headers: req.headers, body });
    const send = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === '/api/recordings') return send(started, 202);
    if (req.url === '/api/recordings?deviceId=' + deviceId) return send({ items: [started] });
    if (req.url === '/api/recordings/' + id) {
      if (!taskMode) return send(started);
      if (!polls++) return send({ ...started, status: 'processing' });
      return send({ ...started, status: 'completed', mode: 'video', autoCrop: true, audio: false,
        count: 1, completedVideos: 1, stopReason: 'videoEnded', sizeBytes: bytes.length,
        parts: [{ index: 1, durationMs: 1000, sizeBytes: bytes.length, downloadUrl: '/api/recordings/' + id + '/file',
          crop: { startMs: 300, endMs: 1300, width: 596, height: 336 } }] });
    }
    if (req.url === '/api/recordings/' + id + '/stop') return send({ ...started, status: 'completed' });
    if (req.url === '/api/recordings/' + id + '/file' || req.url === '/api/recordings/' + id + '/file?part=2') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length });
      res.write(bytes.subarray(0, 8700));
      return res.end(bytes.subarray(8700));
    }
    if (req.url === '/api/runs') {
      kind = body.kind;
      taskMode = body.input.message === '打开微信视频号，静音录制第一条视频，自动裁剪并保存';
      return send({ kind, id, deviceId, status: 'queued' }, 202);
    }
    if (req.url === '/api/runs/' + id) {
      const result = kind === 'chat' ? { answer: 'Playback verified' } : { rounds: [] };
      return send({ kind, id, deviceId, status: 'succeeded', result: { kind, ...result, screenRecording: started } });
    }
    if (req.url.startsWith('/api/runs/' + id + '/events?')) return send({ items: [] });
    send({ code: 'UNEXPECTED_PATH' }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, OMU_API_URL: 'http://127.0.0.1:' + server.address().port, OMU_API_TOKEN: token };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, ['dist/cli.js', ...args, '--json'],
    { env, timeout: 15000, windowsHide: true })).stdout);
  assert.deepEqual(await cli('video', 'start', '--device', deviceId, '--duration-seconds', '120'), started);
  assert.deepEqual(requests[0].body, { deviceId, durationSeconds: 120, audio: true });
  assert.ok(requests[0].headers['idempotency-key']);
  assert.deepEqual(await cli('video', 'list', '--device', deviceId), { items: [started] });
  assert.deepEqual(await cli('video', 'status', '--id', id), started);
  assert.equal((await cli('video', 'stop', '--id', id)).status, 'completed');
  const download = () => cli('video', 'download', '--id', id, '--output', output);
  assert.deepEqual(await download(), { id, output, sizeBytes: bytes.length });
  await assert.rejects(download(), error => JSON.parse(error.stdout).error === 'EEXIST');
  assert.deepEqual(await readFile(output), bytes);
  assert.deepEqual(requests.map(row => row.path), [
    'POST /api/recordings', 'GET /api/recordings?deviceId=' + deviceId, 'GET /api/recordings/' + id,
    'POST /api/recordings/' + id + '/stop', 'GET /api/recordings/' + id + '/file',
  ]);
  assert.equal(requests.at(-1).headers.accept, 'video/mp4');
  const second = join(dir, 'second.mp4');
  assert.deepEqual(await cli('video', 'download', '--id', id, '--part', '2', '--output', second),
    { id, output: second, part: 2, sizeBytes: bytes.length });
  assert.equal(requests.at(-1).path, 'GET /api/recordings/' + id + '/file?part=2');
  assert.deepEqual(await readFile(second), bytes);
  await cli('video', 'start', '--device', deviceId, '--duration-seconds', '14400', '--record-mode', 'live',
    '--reconnect-attempts', '0', '--segment-seconds', '600', '--no-audio');
  assert.deepEqual(requests.at(-1).body, { deviceId, durationSeconds: 14400, mode: 'live', audio: false,
    reconnectAttempts: 0, segmentSeconds: 600 });
  await cli('chat', '--device', deviceId, '--message', 'verify playback', '--detach', '--record-seconds', '60', '--no-audio');
  assert.deepEqual(requests.at(-1).body.input.screenRecording, { durationSeconds: 60, audio: false });
  await cli('chat', '--device', deviceId, '--message', 'open first video', '--detach', '--record-seconds', '300',
    '--record-mode', 'video', '--video-count', '3', '--from-current', '--same-author');
  assert.deepEqual(requests.at(-1).body.input.screenRecording, { durationSeconds: 300, audio: true,
    mode: 'video', count: 3, fromStart: false, sameAuthor: true });
  const chat = await cli('chat', '--device', deviceId, '--message', 'verify playback', '--record-seconds', '120');
  assert.deepEqual(chat.screenRecording, started);
  assert.equal(chat.answer, 'Playback verified');
  const report = await cli('agent', '--device', deviceId, '--task', 'player.check', '--record-seconds', '120');
  assert.deepEqual(requests.at(-2).body.input.screenRecording, { durationSeconds: 120, audio: true });
  assert.deepEqual(report.screenRecording, started);
  await cli('agent', '--device', deviceId, '--task', 'player.check', '--record-seconds', '900',
    '--record-mode', 'timed', '--segment-seconds', '10', '--no-audio');
  assert.deepEqual(requests.at(-2).body.input.screenRecording, { durationSeconds: 900, mode: 'timed',
    segmentSeconds: 10, audio: false });
  const movie = join(dir, 'first.mp4');
  const message = '打开微信视频号，静音录制第一条视频，自动裁剪并保存';
  const task = await cli('task', '--device', deviceId, '--message', message, '--output', movie);
  assert.equal(task.status, 'succeeded');
  assert.equal(task.screenRecording.completedVideos, 1);
  assert.equal(task.screenRecording.parts[0].crop.width, 596);
  assert.equal(task.files[0].output, movie);
  assert.equal(polls, 2);
  assert.equal(requests.filter(r => r.body?.input?.message === message).length, 1);
  assert.deepEqual(await readFile(movie), bytes);
  await assert.rejects(cli('task', '--device', deviceId, '--message', message, '--output', movie), { code: 2 });
  assert.equal(requests.filter(r => r.body?.input?.message === message).length, 1);
  assert.ok(requests.every(row => row.headers.authorization === 'Bearer ' + token));
  const count = requests.length;
  await assert.rejects(cli('chat', '--device', deviceId, '--message', 'verify', '--no-audio'), { code: 2 });
  await assert.rejects(cli('video', 'start', '--device', deviceId, '--duration-seconds', '14401'), { code: 2 });
  await assert.rejects(cli('video', 'stop', '--id', id, '--no-audio'), { code: 2 });
  await assert.rejects(cli('agent', '--device', deviceId, '--task', 'player.check', '--record-mode', 'timed'), { code: 2 });
  assert.equal(requests.length, count);
  await cli('video', 'start', '--device', deviceId, '--record-mode', 'video', '--allow-silent');
  assert.deepEqual(requests.at(-1).body, { deviceId, mode: 'video', durationSeconds: 1800,
    audio: true, allowSilent: true, detectLoop: true });
});

test('recording CLI checks allowed combinations and numeric bounds before opening a file or contacting the host', async () => {
  const api = new ApiClient({ token, fetch: assert.fail });
  const start = ['start', '--device', deviceId, '--duration-seconds', '120'];
  for (const flags of [
    ['--record-mode', 'monitor'], ['--video-count', '1'], ['--from-current'], ['--segment-seconds', '9'],
    ['--segment-seconds', '3601'], ['--reconnect-attempts', '2'], ['--part', '1'],
    ['--record-mode', 'video', '--video-count', '21'], ['--record-mode', 'video', '--video-count', '0'],
    ['--record-mode', 'video', '--segment-seconds', '120'], ['--record-mode', 'live', '--from-current'],
    ['--record-mode', 'live', '--reconnect-attempts', '6'], ['--record-mode', 'live', '--reconnect-attempts', '0.0'],
  ]) await assert.rejects(videoCommand(api, [...start, ...flags]), /INVALID_VIDEO_OPTIONS/);
  for (const part of [0, 1.5, 2001, NaN]) {
    await assert.rejects(videoCommand(api, ['download', '--id', id, '--output', 'file.mp4', '--part', String(part)]),
      /INVALID_VIDEO_OPTIONS/);
    await assert.rejects(api.downloadRecording(id, { part }), { code: 'INVALID_PARAMETER' });
  }
});

test('OpenAPI accepts video and live options on standalone and task requests and validates download indices', async () => {
  function check(path, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.headers = { 'content-type': 'application/json' };
    return operationBody(matchOperation(path, 'POST').operation, req, 8192);
  }
  for (const options of [
    { durationSeconds: 500, mode: 'live', segmentSeconds: 10, reconnectAttempts: 5 },
    { durationSeconds: 14400, mode: 'video', count: 20, fromStart: false, audio: false },
  ]) {
    const input = { deviceId, ...options };
    assert.deepEqual(await check('/api/recordings', input), input);
    for (const kind of ['chat', 'agent']) {
      const fields = kind === 'chat' ? { message: 'Open playback' } : { taskId: 'player.check' };
      const run = { kind, deviceId, input: { ...fields, screenRecording: options } };
      assert.deepEqual(await check('/api/runs', run), run);
    }
  }
  for (const invalid of [{ mode: 'unsupported' }, { count: 21 }, { reconnectAttempts: 6 }, { segmentSeconds: 9 }])
    await assert.rejects(check('/api/recordings', { deviceId, durationSeconds: 30, ...invalid }), { code: 'INVALID_REQUEST' });
  const path = '/api/recordings/' + id + '/file';
  const { operation, pathValues } = matchOperation(path, 'GET');
  const parameters = query => operationParameters(operation, {}, new URL('http://localhost' + path + query), pathValues);
  assert.equal(parameters('?part=2000').part, 2000);
  assert.throws(() => parameters('?part=0'), { code: 'INVALID_PARAMETER' });
  assert.throws(() => parameters('?part=2001'), { code: 'INVALID_PARAMETER' });
  assert.throws(() => parameters('?part=1&part=2'), { code: 'DUPLICATE_PARAMETER' });
});

test('video downloads discard wrong media and incomplete bodies and protect files created during the download', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'incomplete.mp4');
  for (const type of ['application/json', 'video/mp4']) {
    const api = new ApiClient({ token, fetch: async () =>
      new Response('partial', { headers: { 'Content-Type': type, 'Content-Length': '200' } }) });
    await assert.rejects(videoCommand(api, ['download', '--id', id, '--output', output]), { code: 'API_INVALID_RESPONSE' });
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  }
  assert.deepEqual(await readdir(dir), []);
  const api = new ApiClient({ token, fetch: async () => {
    await writeFile(output, 'original', { flag: 'wx' });
    return new Response('clip', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' } });
  } });
  await assert.rejects(videoCommand(api, ['download', '--id', id, '--output', output]), { code: 'EEXIST' });
  assert.equal(await readFile(output, 'utf8'), 'original');
  assert.deepEqual(await readdir(dir), ['incomplete.mp4']);
});
