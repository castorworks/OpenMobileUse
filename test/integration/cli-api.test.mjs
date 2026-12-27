import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ApiClient } from '../../dist/api/client.js';
import { discoverLocalConnection, localConnectionFile, localInstanceHeader } from '../../dist/service/local-connection.js';

const deviceId = '4b72e972-e30b-4db1-9f0c-9ce629ef989e';
const runId = '57246269-2262-4a25-8d88-17b13f58ad28';
const runPath = '/api/runs/' + runId;
const token = 'test-token';
const exec = promisify(execFile);
const summary = (kind, status) => ({
  id: runId, deviceId, kind, status, createdAt: '2026-11-25T08:00:00Z', lastEventId: 1,
});

async function fakeApi(t, handler) {
  const failures = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, request.url === '/healthz' ? undefined : 'Bearer ' + token);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      const send = (value, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(value));
      await handler(request, response, send, body);
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(failures, []);
  });
  return { ...process.env, OMU_API_URL: 'http://127.0.0.1:' + server.address().port, OMU_API_TOKEN: token };
}

const cli = (env, ...args) => exec(process.execPath, ['dist/cli.js', ...args], { env });

test('CLI lists every page of personal guides and rejects an invalid chat reference locally', async t => {
  const first = { id: runId, version: 1, name: 'Search contacts' };
  const second = { id: deviceId, version: 2, name: 'Open settings' };
  const env = await fakeApi(t, (req, _response, send) => {
    if (req.url === '/api/guides') return send({ items: [first], nextCursor: 'more' });
    assert.equal(req.url, '/api/guides?cursor=more');
    send({ items: [second] });
  });
  assert.deepEqual(JSON.parse((await cli(env, 'guides', '--json')).stdout).guides, [first, second]);
  for (const ref of ['wrong', runId + '@0', runId + '@1@2'])
    await assert.rejects(cli(env, 'chat', '--device', deviceId, '--guide', ref, '--message', 'Check settings'),
      error => error.code === 2 && error.stderr.includes('--guide'));
});

test('CLI rejects obsolete commands and non-Markdown chat output before operating a phone', async t => {
  const env = await fakeApi(t, () => assert.fail('unexpected service request'));
  const help = (await cli(env, '--help')).stdout;
  assert.doesNotMatch(help, /omu (?:run|skills) |--(?:script|skill)/);
  for (const args of [['skills'], ['run', '--device', deviceId], ['chat', '--device', deviceId, '--message', 'Open settings',
    '--output', 'demo.json'], ['chat', '--device', deviceId, '--message', 'Open settings', '--script', 'file']])
    await assert.rejects(cli(env, ...args), error => error.code === 2);
});

test('CLI switches help and validation messages using the argument, environment and system locale', async () => {
  const env = { ...process.env, OMU_LANG: 'zh_CN', LC_ALL: 'C', OMU_API_URL: 'http://127.0.0.1:18765' };
  assert.match((await cli(env, '--help')).stdout, /环境变量/);
  assert.match((await cli(env, '--lang', 'en-US', '--help')).stdout, /Environment/);
  assert.match((await cli(env, 'serve', '--help', '--lang=zh-CN')).stdout, /启动 Open Mobile Use 服务/);
  assert.match((await cli({ ...env, OMU_LANG: '', LC_ALL: 'zh_CN.UTF-8' }, '--help')).stdout, /环境变量/);
  const system = { ...env, OMU_LANG: 'fr', LC_ALL: 'fr_FR.UTF-8', LC_MESSAGES: 'zh-CN', LANG: 'en-GB' };
  assert.match((await cli(system, '--help')).stdout, /Environment/);
  assert.match((await cli({ ...system, LC_ALL: '' }, '--help')).stdout, /环境变量/);
  assert.match((await cli({ ...system, LC_ALL: '', LC_MESSAGES: '', LANG: 'zh_CN.UTF-8' }, '--help')).stdout, /环境变量/);
  await assert.rejects(cli(env, '--lang', 'fr', '--help'), (error) => error.code === 2 && /需要 en 或 zh-CN/.test(error.stderr));
  await assert.rejects(cli(env, 'doctor'), (error) => error.code === 2 && /设备 ID/.test(error.stderr));
  await assert.rejects(cli(env, 'doctor', '--bogus'), (error) => error.code === 2 && /未知选项.*--bogus/.test(error.stderr));
  await assert.rejects(cli(env, '--lang=en', 'doctor'), (error) => error.code === 2 && /ID from omu devices/.test(error.stderr));
});

test('CLI subcommand help is localized and does not require a service connection', async () => {
  const env = { ...process.env, OMU_API_URL: 'invalid', OMU_API_TOKEN: '' };
  for (const [command, en, zh] of [
    ['auth', /Create or revoke/, /创建或撤销/],
    ['devices', /List devices/, /列出服务发现的设备/],
    ['tap', /Tap a control/, /点击设备屏幕/],
    ['recentApps', /system app switcher/, /系统最近任务/],
  ]) {
    const english = (await cli(env, command, '--help', '--lang=en')).stdout;
    const chinese = (await cli(env, '--lang=zh-CN', command, '--help')).stdout;
    assert.match(english, en);
    assert.match(chinese, zh);
    assert.ok(english.includes(`omu ${command} `));
    assert.ok(chinese.includes(`omu ${command} `));
  }
});

test('CLI connection errors preserve JSON and localize hints when requested for humans', async () => {
  const env = { ...process.env, OMU_API_URL: 'http://127.0.0.1:18765', OMU_API_TOKEN: '' };
  const expected = { status: 'failed', error: 'API_TOKEN_REQUIRED' };
  for (const [lang, hint] of [['zh-CN', /设置服务访问令牌/], ['en', /Set OMU_API_TOKEN/]]) {
    await assert.rejects(cli(env, `--lang=${lang}`, 'devices'), (error) => {
      assert.deepEqual(JSON.parse(error.stdout), expected);
      return error.code === 2 && hint.test(error.stderr);
    });
  }
  await assert.rejects(cli(env, 'devices', '--json', '--lang=zh-CN'), (error) => {
    assert.deepEqual(JSON.parse(error.stdout), expected);
    return error.code === 2 && error.stderr === '';
  });
});

test('CLI doctor localizes remediation hints and preserves its structured report', async (t) => {
  const env = await fakeApi(t, (request, _response, send) => {
    if (request.url === '/api/runs') return send(summary('diagnose', 'queued'), 202);
    assert.equal(request.url, runPath);
    send({
      ...summary('diagnose', 'failed'), reason: 'DEVICE_LOCKED', artifacts: [],
      result: { kind: 'diagnose', controllable: false, probes: [{ stage: 'session', ok: false, error: 'DEVICE_LOCKED' }] },
    });
  });
  const args = ['doctor', '--device', deviceId];
  let report;
  await assert.rejects(cli(env, ...args, '--lang', 'zh-CN'), (error) => {
    report = JSON.parse(error.stdout);
    assert.equal(report.reason, 'DEVICE_LOCKED');
    return error.code === 1 && /请解锁手机/.test(error.stderr);
  });
  await assert.rejects(cli(env, ...args, '--lang=en'), (error) => {
    assert.deepEqual(JSON.parse(error.stdout), report);
    return error.code === 1 && /Unlock the phone/.test(error.stderr);
  });
  await assert.rejects(cli(env, ...args, '--lang=zh-CN', '--json'), (error) => {
    assert.deepEqual(JSON.parse(error.stdout), report);
    return error.code === 1 && error.stderr === '';
  });
});

test('CLI without an explicit URL discovers only a verified local daemon', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-cli-discovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let probes = 0;
  const env = await fakeApi(t, (request, response, send) => {
    if (request.url === '/healthz') {
      probes++;
      response.setHeader(localInstanceHeader, runId);
      return send({ status: 'ok' });
    }
    if (request.url === '/api/devices?refresh=true') return send({ items: [] });
    assert.equal(request.url, '/api/capabilities');
    return send({ drivers: [] });
  });
  const file = join(directory, localConnectionFile);
  const url = env.OMU_API_URL;
  const save = (instanceId, address = url) => writeFile(file, JSON.stringify({ url: address, instanceId }), { mode: 0o600 });
  await save(deviceId);
  assert.equal(await discoverLocalConnection(directory), undefined);
  await save(runId, 'https://example.invalid');
  assert.equal(await discoverLocalConnection(directory), undefined);
  assert.equal(probes, 1);
  await save(runId);
  if (process.platform !== 'win32') {
    await chmod(file, 0o644);
    assert.equal(await discoverLocalConnection(directory), undefined);
    await chmod(file, 0o600);
  }
  delete env.OMU_API_URL;
  env.OMU_API_STATE_DIR = directory;
  assert.deepEqual(JSON.parse((await cli(env, 'devices', '--json')).stdout).devices, []);
  assert.equal(probes, 2);
});

test('CLI discovery uses server IDs and coordinate actions carry the capture token', async (t) => {
  let submissions = 0;
  const env = await fakeApi(t, (request, _response, send, body) => {
    if (request.url === '/api/devices?refresh=true') return send({
      items: [{ id: deviceId, name: 'Phone', platform: 'android', state: 'available' }],
    });
    if (request.url === '/api/capabilities') return send({
      drivers: [{ platform: 'android', available: true }, { platform: 'ios', available: false }],
    });
    if (request.url === '/api/runs') {
      submissions++;
      assert.ok(request.headers['idempotency-key']);
      assert.deepEqual(body, {
        kind: 'step', deviceId,
        input: { step: { action: 'tap', x: 0.5, y: 0.25 }, observationId: 'server-observation-1' },
      });
      return send(summary('step', 'queued'), 202);
    }
    assert.equal(request.url, runPath);
    send({ ...summary('step', 'succeeded'), artifacts: [], result: { kind: 'step', action: 'tap' } });
  });
  const listing = JSON.parse((await cli(env, 'devices', '--json')).stdout);
  assert.equal(listing.devices[0].id, deviceId);
  assert.deepEqual(listing.unavailable, ['ios']);
  const args = ['tap', '--device', deviceId, '--x', '0.5', '--y', '0.25'];
  await assert.rejects(cli(env, ...args), (error) => error.code === 2 && /--observation/.test(error.stderr));
  const result = JSON.parse((await cli(env, ...args, '--lang', 'zh-CN', '--observation', 'server-observation-1')).stdout);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.runId, runId);
  assert.equal(submissions, 1);
});

test('CLI downloads captures and drafts SKILL.md from the current conversation recording', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let kind;
  const screenshot = Buffer.from('mock PNG bytes');
  const layout = Buffer.from('<layout />');
  const recording = { platform: 'harmony', steps: [{ action: 'tap', label: 'Settings', x: 0.42 }] };
  const markdown = '---\nname: Confirm settings\ndescription: Check the phone settings page.\n---\nVerify the title.';
  const env = await fakeApi(t, (request, response, send, body) => {
    if (request.url === '/api/runs') {
      kind = body.kind;
      if (kind === 'capture') assert.deepEqual(body.input, { includeLayout: true });
      else assert.deepEqual(body.input, { message: 'Confirm Settings', modelProfile: 'local', useImages: true });
      return send(summary(kind, 'starting'), 202);
    }
    if (request.url === runPath + '/artifacts/screen') return response.end(screenshot);
    if (request.url === runPath + '/artifacts/layout') return response.end(layout);
    if (request.url === '/api/conversations/' + runId + '/recording?throughTurn=1') return send(recording);
    if (request.url === '/api/guides/learn') {
      assert.equal(request.method, 'POST');
      assert.deepEqual(body, { modelProfile: 'local', language: 'zh-CN', goal: 'Confirm Settings',
        recording: { platform: 'harmony', steps: [{ action: 'tap', label: 'settings' }] } });
      return send({ markdown });
    }
    if (request.url.startsWith(runPath + '/events')) return send({ items: [{
      sequence: 1, type: 'run.progress', data: { name: 'Read screen', status: 'observed' },
    }], lastEventId: 1 });
    assert.equal(request.url, runPath);
    if (kind === 'capture') return send({
      ...summary(kind, 'succeeded'),
      result: { kind, stable: true, observationId: 'observation-1', controls: [] },
      artifacts: [
        { kind: 'screenshot', mediaType: 'image/png', url: runPath + '/artifacts/screen' },
        { kind: 'layout', mediaType: 'application/xml', url: runPath + '/artifacts/layout' },
      ],
    });
    send({
      ...summary(kind, 'succeeded'),
      result: { kind, answer: 'Settings is open', conversationId: runId, turn: 1, confirmedStepCount: 1 },
      artifacts: [],
    });
  });
  const frame = JSON.parse((await cli(env, 'inspect', '--device', deviceId, '--output', directory, '--include-layout')).stdout);
  assert.deepEqual(await readFile(join(frame.directory, 'screen.png')), screenshot);
  assert.deepEqual(await readFile(join(frame.directory, 'layout.xml')), layout);
  const controls = JSON.parse(await readFile(join(frame.directory, 'controls.json'), 'utf8'));
  assert.equal(controls.observationId, 'observation-1');
  const output = join(directory, '技能.md');
  const chat = JSON.parse((await cli(
    env, '--lang=zh-CN', 'chat', '--device', deviceId, '--message', 'Confirm Settings', '--model-profile', 'local', '--vision', '--output', output,
  )).stdout);
  assert.equal(chat.stepCount, 1);
  assert.equal(chat.guideFile, output);
  assert.deepEqual(chat.events, [{ name: 'Read screen', status: 'observed' }]);
  assert.equal(await readFile(output, 'utf8'), markdown);
});

test('chat exports the parent recording and counts every run when the last turn only summarizes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'SKILL.md');
  const child = '00dd3c42-025b-4d5c-a137-fbcf42142ebe';
  const first = { ...summary('chat', 'failed'), conversationId: runId, reason: 'TIME_BUDGET',
    startedAt: '2026-11-25T08:00:00Z', finishedAt: '2026-11-25T08:05:00Z',
    result: { kind: 'chat', conversationId: runId, turn: 1, autoContinuable: true, replyRequested: false,
      continuedBy: child, modelCalls: 12, confirmedStepCount: 1,
      tokenUsage: { reportedCalls: 10, promptTokens: 500, completionTokens: 20, cachedTokens: 22, cacheMissTokens: 478 } } };
  const last = { ...summary('chat', 'succeeded'), id: child, conversationId: runId,
    startedAt: first.finishedAt, finishedAt: '2026-11-25T08:05:03Z',
    result: { kind: 'chat', conversationId: runId, turn: 2, modelCalls: 1, confirmedStepCount: 0, answer: 'Done',
      tokenUsage: { reportedCalls: 1, promptTokens: 80, completionTokens: 12, cachedTokens: 0 } } };
  const markdown = '---\nname: Confirm settings\ndescription: Check the phone settings page.\n---\nVerify the title.';
  const env = await fakeApi(t, (request, _response, send, body) => {
    if (request.url === '/api/runs') return send(summary('chat', 'queued'), 202);
    if (request.url === runPath) return send(first);
    if (request.url === '/api/runs/' + child) return send(last);
    if (request.url.includes('/events?')) return send({ items: [] });
    if (request.url === '/api/conversations/' + runId + '/recording?throughTurn=2')
      return send({ platform: 'android', steps: [{ action: 'goHome' }] });
    assert.equal(request.url, '/api/guides/learn');
    assert.deepEqual(body.recording.steps, [{ action: 'goHome' }]);
    send({ markdown });
  });
  const report = JSON.parse((await cli(env, 'chat', '--device', deviceId, '--message', 'Confirm settings',
    '--output', output, '--json')).stdout);
  assert.deepEqual(report.runIds, [runId, child]);
  assert.equal(report.runId, child);
  assert.equal(report.answer, 'Done');
  assert.equal(report.stepCount, 1);
  assert.equal(report.confirmedStepCount, 1);
  assert.equal(report.modelCalls, 13);
  assert.deepEqual(report.tokenUsage, { reportedCalls: 11, promptTokens: 580, completionTokens: 32, cachedTokens: 22 });
  assert.deepEqual(report.segments.map(part => part.tokenUsage), [first.result.tokenUsage, last.result.tokenUsage]);
  assert.equal(report.started, first.startedAt);
  assert.equal(report.durationMs, 303000);
  assert.deepEqual(report.segments.map(part => [part.runId, part.confirmedStepCount, part.modelCalls]),
    [[runId, 1, 12], [child, 0, 1]]);
  assert.equal(await readFile(output, 'utf8'), markdown);
});

test('an interrupted CLI retries submission by key and waits for the cancellation terminal state', async (t) => {
  let key;
  let cancellations = 0;
  let polls = 0;
  const env = await fakeApi(t, (request, response, send, body) => {
    if (request.url === '/api/runs') {
      assert.equal(body.kind, 'step');
      assert.deepEqual(body.input.step, { action: 'ensureDeviceReady' });
      if (!key) {
        key = request.headers['idempotency-key'];
        return response.destroy();
      }
      assert.equal(request.headers['idempotency-key'], key);
      return send(summary('step', 'queued'), 202);
    }
    if (request.url === runPath + '/cancel') {
      cancellations++;
      return send({ ...summary('step', 'cancelling'), artifacts: [] }, 202);
    }
    assert.equal(request.url, runPath);
    const status = ++polls === 1 ? 'cancelling' : 'cancelled';
    send({ ...summary('step', status), reason: 'CANCELLED', artifacts: [] });
  });
  const simulatedInterrupt = `
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const response = await nativeFetch(url, options);
      if (new URL(url).pathname === '/api/runs' && options.method === 'POST') process.emit('SIGINT');
      return response;
    };
    process.argv.splice(1, 0, 'dist/cli.js');
    await import('./dist/cli.js');
  `;
  await assert.rejects(
    exec(process.execPath, ['--input-type=module', '-e', simulatedInterrupt, '--', 'prepare', '--device', deviceId], { env }),
    (error) => error.code === 1 && JSON.parse(error.stdout).status === 'cancelled',
  );
  assert.equal(cancellations, 1);
  assert.equal(polls, 2);
});

test('the shared client parses split SSE and sends a resume cursor with bearer auth', async () => {
  const chunks = [
    ': heartbeat\r', '\nid: 3\r\nevent: run.status\r\ndata: {"sequence":3,\r\n',
    'data: "type":"run.status","at":"now","data":{"status":"succeeded"}}\r\n\r\n',
    'id: 3\ndata: {"sequence":3,"type":"run.status","at":"now","data":{}}\n\n',
  ];
  let calls = 0;
  const api = new ApiClient({
    baseURL: 'https://local.example',
    token,
    fetch: async (url, options) => {
      calls++;
      assert.equal(url.pathname, runPath + '/events');
      assert.equal(options.headers.get('Authorization'), 'Bearer ' + token);
      assert.equal(options.headers.get('Last-Event-ID'), '2');
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const events = [];
  for await (const event of api.events(runId, { after: 2 })) events.push(event);
  assert.deepEqual(events, [{ sequence: 3, type: 'run.status', at: 'now', data: { status: 'succeeded' } }]);
  await assert.rejects(api.request('https://different.example/api/runs'), { code: 'API_INVALID_URL' });
  assert.equal(calls, 1);
});
