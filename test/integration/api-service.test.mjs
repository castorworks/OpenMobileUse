import { intentReply } from '../helpers/intent.mjs';
import { recordingPackets } from '../helpers/recording-packets.mjs';
import { verifiedAndroidVisualView } from '../../dist/perception/capture.js';
import assert from 'node:assert/strict';
import { chatArguments } from '../helpers/chat-call.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { apiDocument, matchOperation } from '../../dist/api/contract.js';
import { ApiClient } from '../../dist/api/client.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { createApiServer } from '../../dist/api/server.js';
import { xmlControls } from '../../dist/perception/layout/native.js';

const app = 'example.settings';
const target = { id: 'test-bridge', platform: 'android', model: 'Mock phone', connection: 'usb', state: 'device', available: true };
const secret = 'test-' + randomUUID();
const selector = { id: 'open_settings' };
const action = { action: 'tap', ...selector };
const scope = { platform: 'android', steps: [action] };
const require = createRequire(import.meta.url);
const Ajv = require('ajv/dist/2020.js').default;
const ajv = new Ajv({ strict: false });
require('ajv-formats').default(ajv);
const schemaId = 'urn:open-mobile-use:test-contract';
ajv.addSchema({ $id: schemaId, components: apiDocument.components });

function checkJsonResponse(response, method, body) {
  const { operation } = matchOperation(new URL(response.url).pathname, method);
  const definition = operation.responses[response.status];
  const described = definition.$ref ? apiDocument.components.responses[definition.$ref.split('/').at(-1)] : definition;
  const media = response.headers.get('content-type').split(';')[0];
  const schema = described.content[media].schema;
  const validate = ajv.compile(schema.$ref ? { $ref: schemaId + schema.$ref } : schema);
  assert.ok(validate(body), JSON.stringify({ operation: operation.operationId, errors: validate.errors, body }));
  return body;
}

function mockDevices(image) {
  let activated = false;
  const afterTap = {};
  let operationGate;
  const actions = [];
  const control = {
    ...selector, labels: ['Settings'], role: 'android.widget.Button', bounds: { x: 10, y: 40, width: 60, height: 20 },
    enabled: true, clickable: true, editable: false, focused: false, secret: false,
  };
  const drivers = {
    discover: async (platform) => platform === 'android' ? [{ ...target, hardwareKey: 'test-hardware' }] : [],
    status: async (platform) => ({ platform, available: platform === 'android' }),
    toolchain: async () => ({ driver: 'mock' }),
    async open(_target, dispatch) {
      const device = {
        screen: drivers.screen,
        snapshot: async () => ({
          app, window: activated ? 'settings' : 'current', width: 100, height: 150, rotation: 0,
          controls: activated ? [control, { ...control, id: 'done', labels: ['Done'] }] : [control],
          layout: '<hierarchy/>',
          ...(activated && afterTap),
        }),
        screenshot: async () => image,
        foregroundApp: async () => activated && afterTap.app || app,
        observe: async () => ({ page: 'other' }),
        close: async () => {},
        perform: (step) => dispatch(step.kind, async () => {
          actions.push(step.kind);
          await operationGate;
          activated = true;
        }),
      };
      return { device, close: device.close };
    },
    close: async () => {},
  };
  return { actions, drivers, afterTap, blockUntil: (value) => { operationGate = value; } };
}

async function modelServer() {
  let dialogue;
  let choose;
  let classify;
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const { messages, tools } = JSON.parse(raw);
    const classification = intentReply({ messages, tools });
    if (classification) return res.end(JSON.stringify(classify?.(classification) ?? classification));
    const message = messages.findLast((entry) => entry.role === 'user' && typeof entry.content === 'string');
    const observation = JSON.parse(message.content);
    dialogue = JSON.parse(messages[1].content).dialogue;
    const names = tools.map(tool => tool.function.name);
    calls.push({ dialogue, observation, names });
    const [name, args] = choose?.(observation, tools) ?? (names.includes('act') ? ['act', { action: 'open' }] :
      ['finish', { evidence: observation.controls[0]?.ref, message: 'Settings visible.' }]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock', usage: { prompt_tokens: 123, completion_tokens: 17,
      prompt_cache_hit_tokens: 42, prompt_cache_miss_tokens: 81 }, choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant',
      tool_calls: [{
        id: 'call', type: 'function', function: {
          name, arguments: chatArguments(name, observation.observationId, args),
        },
      }],
    } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => server.close(),
    get dialogue() { return dialogue; },
    set choose(handler) { choose = handler; },
    set classify(handler) { classify = handler; },
    calls,
  };
}

async function setup(t, configs = { default: {} }, serverOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-api-service-'));
  const original = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = directory;
  const image = await sharp({ create: { width: 100, height: 150, channels: 3, background: 'white' } }).png().toBuffer();
  const { drivers, actions, afterTap, blockUntil } = mockDevices(image);
  const model = await modelServer();
  const service = await createApiServer({
    ...serverOptions,
    directory: join(directory, 'api'),
    port: 0,
    bootstrapToken: secret,
    drivers,
    profiles: Object.entries(configs).map(([id, config]) => ({
      id, config: { model: 'mock', baseURL: model.url, ...config },
    })),
  });
  t.after(async () => {
    await service.close();
    model.close();
    if (original === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = original;
    await rm(directory, { recursive: true, force: true });
  });
  const request = (path, { method = 'GET', body, headers, token = secret } = {}) => fetch(service.url + path, {
    method, headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const get = async (path) => {
    const res = await request(path);
    assert.equal(res.status, 200, await res.clone().text());
    return checkJsonResponse(res, 'GET', await res.json());
  };
  const { items: [device] } = await get('/api/devices');
  const submit = (kind, input, key = randomUUID(), extra = {}) => request('/api/runs', {
    method: 'POST', body: { deviceId: device.id, kind, input, ...extra }, headers: { 'Idempotency-Key': key },
  });
  const accepted = async (...args) => {
    const res = await submit(...args);
    assert.equal(res.status, 202, await res.clone().text());
    const run = checkJsonResponse(res, 'POST', await res.json());
    assert.equal(res.headers.get('location'), '/api/runs/' + run.id);
    return run;
  };
  const wait = async (id) => {
    const signal = AbortSignal.timeout(8000);
    for (;;) {
      const run = await get('/api/runs/' + id);
      if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
      await sleep(20, undefined, { signal });
    }
  };
  return { url: service.url, directory, get, request, device, drivers, submit, accepted, wait, image, actions, afterTap, blockUntil, model };
}

test('external agent observes, acts and verifies through separate CLI processes without a model', async t => {
  const { url, device, actions, submit, get, model, afterTap } = await setup(t, {});
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['dist/cli.js', ...args, '--device', device.id, '--json'], {
        env: { ...process.env, OMU_API_URL: url, OMU_API_TOKEN: secret }, timeout: 15000,
      });
    return JSON.parse(stdout);
  };
  const before = await cli('observe');
  const { ref, labels } = before.elements[0];
  assert.ok(ref);
  assert.deepEqual(labels, ['Settings']);
  assert.equal((await get('/api/runs/' + before.runId)).result.controls[0].ref, ref);
  const observationId = before.observationId;
  const step = { action: 'tap', ref };
  assert.equal((await submit('step', { step })).status, 400);
  assert.equal((await submit('step', { observationId, step: { ...step, x: 0, y: 0 } })).status, 400);
  assert.equal((await submit('step', { observationId, step: { ...step, action: 'input', text: 'x' } })).status, 422);
  assert.equal((await submit('step', { observationId: randomUUID(), step })).status, 409);
  await assert.rejects(cli('act', 'tap', '--ref', ref),
    err => err.code === 2 && JSON.parse(err.stdout).error === 'OBSERVATION_REQUIRED');
  await assert.rejects(cli('observe', '--format', 'xml'),
    err => err.code === 2 && JSON.parse(err.stdout).error === 'INVALID_OBSERVE_FORMAT');
  assert.deepEqual(actions, []);
  const tap = ['act', 'tap', '--observation', observationId, '--ref', ref];
  assert.equal((await cli(...tap)).status, 'succeeded');
  const after = await cli('observe', '--format', 'json');
  assert.ok(after.controls.some(c => c.labels.includes('Done')));
  assert.equal((await submit('step', { observationId: after.observationId, step })).status, 422);
  await assert.rejects(cli(...tap), err => JSON.parse(err.stdout).error === 'STALE_OBSERVATION');
  assert.deepEqual(actions, ['tap']);
  const editor = { ...after.controls[0], role: 'android.widget.EditText', editable: true, labels: ['Search'], id: 'search' };
  delete editor.ref;
  afterTap.controls = [editor];
  const field = await cli('observe');
  assert.equal(field.elements[0].editable, true);
  assert.equal((await cli('act', 'input', '--observation', field.observationId,
    '--ref', field.elements[0].ref, '--text', 'example')).status, 'succeeded');
  afterTap.controls = [{ ...editor, secret: true, labels: ['private-value'] }];
  const blocked = await cli('observe');
  assert.equal(blocked.blockedReason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.deepEqual(blocked.elements, []);
  assert.deepEqual(actions, ['tap', 'input']);
  assert.deepEqual(model.calls, []);
});

test('device monitoring reads only authorized idle screens and does not wait for iOS or start sessions', async t => {
  const { directory, get, request, device, drivers } = await setup(t);
  const data = new ApiData(join(directory, 'api'));
  const viewer = data.issueToken('viewer', ['devices:read'], [device.id]);
  const other = data.issueToken('other', ['devices:read', 'devices:control'], [randomUUID()]);
  data.close();
  const ios = Promise.withResolvers();
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; ios.resolve([]); }, 3000);
  const discover = drivers.discover;
  drivers.discover = platform => platform === 'ios' ? ios.promise : discover(platform);
  drivers.open = t.mock.fn();
  const state = { power: 'awake', lock: 'swipe' };
  drivers.screenState = t.mock.fn(async () => state);
  const path = '/api/devices?monitor=true';
  try {
    assert.equal((await get('/api/capabilities')).deviceMonitor, true);
    assert.equal((await get('/api/devices')).items[0].screenState, undefined);
    assert.equal((await (await request(path, { token: viewer.token })).json()).items[0].screenState, undefined);
    assert.deepEqual((await (await request(path, { token: other.token })).json()).items, []);
    assert.equal(drivers.screenState.mock.callCount(), 0);
    assert.deepEqual((await get(path)).items[0].screenState, state);
    assert.equal(drivers.screenState.mock.calls[0].arguments[0].id, target.id);
    drivers.screenState = async () => { throw Error('BRIDGE_TIMEOUT'); };
    const [item] = (await get(path)).items;
    assert.equal(item.screenState, undefined);
    assert.equal(item.state, 'available');
    assert.equal(drivers.open.mock.callCount(), 0);
    assert.equal(timedOut, false);
  } finally {
    clearTimeout(deadline);
    ios.resolve([]);
  }
  drivers.discover = async () => [];
  assert.equal((await get(path + '&refresh=true')).items[0].state, 'offline');
});

test('standalone CLI controls screen policy, monitors devices and follows a detached chat', async t => {
  const { url, device, drivers, actions } = await setup(t);
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['dist/cli.js', ...args, '--json'], {
      env: { ...process.env, OMU_API_URL: url, OMU_API_TOKEN: secret }, timeout: 15000,
    });
    return JSON.parse(stdout);
  };
  assert.equal((await cli('anti-idle', '--device', device.id, '--mode', 'off')).devices[0].mode, 'off');
  assert.equal((await cli('anti-idle', '--device', device.id, '--mode', 'inherit')).devices[0].mode, 'inherit');
  assert.equal((await cli('devices', '--monitor')).devices[0].id, device.id);
  const open = drivers.open;
  let first = true;
  drivers.open = async (...args) => {
    const session = await open(...args);
    if (first) {
      session.device.snapshot = async () => { throw Error('TIME_BUDGET'); };
      first = false;
    }
    return session;
  };
  const root = await cli('chat', '--device', device.id, '--message', 'Read settings', '--max-continuations', '1', '--detach');
  const final = await cli('runs', '--id', root.id, '--wait');
  assert.equal(final.status, 'succeeded');
  assert.equal(final.result.turn, 2);
  assert.equal((await cli('runs', '--id', root.id)).result.continuedBy, final.id);
  assert.ok((await cli('runs', '--device', device.id)).items.some(run => run.id === root.id));
  assert.equal((await cli('runs', '--active')).items.length, 0);
  const reply = await cli('chat', '--device', device.id, '--message', 'Read again', '--conversation', root.conversationId);
  assert.equal(reply.status, 'succeeded');
  assert.deepEqual(actions, []);
});

test('chat uses the configured model budget unless the request overrides it', async t => {
  const { get, accepted, wait, submit } = await setup(t, undefined, { limits: { defaultMaxModelCalls: 1 } });
  assert.equal((await get('/api/capabilities')).limits.defaultMaxModelCalls, 1);
  const run = async input => wait((await accepted('chat', { message: 'Inspect this screen', ...input })).id);
  assert.equal((await run({})).reason, 'MODEL_CALL_BUDGET');
  assert.equal((await run({ maxModelCalls: 2000 })).status, 'succeeded');
  assert.equal((await submit('chat', { message: 'Inspect', maxModelCalls: 10001 })).status, 400);
});

test('CLI constraints apply on the service and explicit read-only operations cannot mutate the phone', async t => {
  const { url, device, actions, model, submit, wait, accepted } = await setup(t);
  const invoke = (...args) => promisify(execFile)(process.execPath, ['dist/cli.js', 'chat', '--device', device.id,
    '--message', 'Inspect this screen', '--json', ...args], {
    env: { ...process.env, OMU_API_URL: url, OMU_API_TOKEN: secret }, timeout: 15000,
  });
  const chat = await invoke('--mode', 'observe', '--forbid-effects', 'send,pay', '--max-model-calls', '10000');
  assert.equal(JSON.parse(chat.stdout).status, 'succeeded');
  assert.deepEqual(JSON.parse(chat.stdout).modelUsage, { intent: 1, planning: 1, review: 0, perception: 0, retries: 0 });
  assert.deepEqual(JSON.parse(chat.stdout).tokenUsage, { reportedCalls: 1, promptTokens: 123,
    completionTokens: 17, cachedTokens: 42, cacheMissTokens: 81 });
  assert.equal(model.calls.at(-1).names.includes('tap'), false);
  await assert.rejects(invoke('--mode', 'almost'), { code: 2 });
  assert.equal((await submit('chat', { message: 'skip ad', constraints: { mode: 'observe' } })).status, 422);
  assert.equal((await submit('chat', { message: 'test', constraints: { forbiddenEffects: ['other'] } })).status, 400);
  assert.equal((await submit('chat', { message: 'test', maxModelCalls: 0 })).status, 400);
  model.choose = () => ['tap', { target: 'n1' }];
  const denied = await wait((await accepted('chat', { message: 'Inspect', constraints: { mode: 'observe' } })).id);
  assert.equal(denied.reason, 'ACTION_NOT_AUTHORIZED');
  assert.deepEqual(actions, []);
});

test('automatic continuation inherits the original restrictions and only the remaining model attempts', async t => {
  const { accepted, wait, drivers, model, actions } = await setup(t);
  const open = drivers.open;
  let sessions = 0;
  drivers.open = async (...args) => {
    const session = await open(...args);
    if (++sessions % 2) session.device.snapshot = async () => { throw Error('TIME_BUDGET'); };
    return session;
  };
  for (const maxModelCalls of [3, 2]) {
    const parent = await wait((await accepted('chat', { message: 'Inspect', maxModelCalls,
      constraints: { mode: 'observe' }, maxContinuations: 1 })).id);
    assert.equal(parent.reason, 'TIME_BUDGET');
    assert.ok(parent.result.continuedBy);
    const child = await wait(parent.result.continuedBy);
    assert.equal(parent.result.modelCalls + child.result.modelCalls, maxModelCalls);
    if (maxModelCalls === 3) {
      assert.equal(child.status, 'succeeded');
      assert.equal(model.calls[0].names.includes('tap'), false);
    } else assert.equal(child.reason, 'MODEL_CALL_BUDGET');
  }
  assert.equal(model.calls.length, 1);
  assert.deepEqual(actions, []);
});

test('later intent classification cannot widen an inferred observation-only task on timeout', async t => {
  const { accepted, wait, drivers, model, actions } = await setup(t);
  const open = drivers.open;
  let calls = 0;
  model.classify = response => {
    if (++calls === 1) {
      const fn = response.choices[0].message.tool_calls[0].function;
      fn.arguments = JSON.stringify({ observationId: 'intent', mode: 'observe', effects: [] });
    }
    return response;
  };
  drivers.open = async (...args) => {
    const session = await open(...args);
    const snapshot = session.device.snapshot;
    session.device.snapshot = async () => {
      if (calls === 1) throw Error('TIME_BUDGET');
      return snapshot();
    };
    return session;
  };
  const parent = await wait((await accepted('chat', { message: 'Inspect', maxContinuations: 1 })).id);
  const child = await wait(parent.result.continuedBy);
  assert.equal(child.status, 'succeeded', child.reason);
  assert.equal(calls, 2);
  assert.ok(!model.calls[0].names.includes('tap'));
  assert.deepEqual(actions, []);
});

test('chat returns separate screen and business evidence for two writes without replaying either', async t => {
  const { drivers, actions, wait, accepted, submit, model } = await setup(t);
  const save = { effect: 'state', condition: 'Address saved', minimum: 'L3' };
  const order = { effect: 'order', condition: 'Order confirmed', minimum: 'L3' };
  model.classify = response => {
    response.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({
      observationId: 'intent', mode: 'operate', effects: ['order'], criteria: [save, order],
    });
    return response;
  };
  const open = drivers.open;
  drivers.open = async (...args) => {
    const session = await open(...args);
    const initial = await session.device.snapshot();
    const button = initial.controls[0];
    session.device.snapshot = async () => ({
      ...initial,
      controls: actions.length >= 2
        ? [{ ...button, id: 'receipt', labels: ['Order confirmed'], clickable: false, role: 'android.widget.TextView' }]
        : [
          { ...button, id: 'save', labels: [actions.length ? 'Saved' : 'Save'] },
          { ...button, id: 'order', labels: ['Place order'], bounds: { ...button.bounds, y: 90 } },
        ],
    });
    return session;
  };
  model.choose = obs => {
    const ref = id => obs.controls.find(c => c.id === id)?.ref;
    if (ref('receipt')) return ['finish', { evidence: ref('receipt'), message: 'Address saved and order confirmed.' }];
    return obs.awaitingResult
      ? ['tap', { target: ref('order'), resultRef: ref('save') }]
      : ['tap', { target: ref('save') }];
  };
  const input = { message: 'Save the address and place the order.', record: false };
  const key = randomUUID();
  const run = await wait((await accepted('chat', input, key)).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.completion.state, 'complete');
  assert.deepEqual(run.result.completion.criteria, [
    { ...save, verified: true, afterAction: 1, source: 'native', level: 'L3' },
    { ...order, minimum: 'L4', verified: true, afterAction: 2, source: 'native', level: 'L4' },
  ]);
  assert.equal(run.result.modelCalls, 4);
  const repeated = await submit('chat', input, key);
  assert.equal(repeated.status, 200);
  assert.equal(checkJsonResponse(repeated, 'POST', await repeated.json()).id, run.id);
  assert.deepEqual(actions, ['tap', 'tap']);
});

test('unrepairable acceptance criteria stop before the device and return a localized explanation', async t => {
  const { model, actions, accepted, wait } = await setup(t);
  model.classify = response => {
    response.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({
      observationId: 'intent', mode: 'operate', effects: ['send'],
      criteria: [{ effect: 'send', minimum: 'L3', condition: '新消息', scope: 'Wrong recipient' }],
    });
    return response;
  };
  const run = await wait((await accepted('chat', { message: '给 Sam 发送一条问候' })).id);
  assert.equal(run.reason, 'INVALID_ACTION_INTENT');
  assert.match(run.result.answer, /本轮尚未操作手机/);
  assert.equal(run.result.modelUsage.intent, 2);
  assert.equal(run.result.modelUsage.planning, 0);
  assert.deepEqual(actions, []);
});

test('a fresh request with identical content acts again, an idempotent retry reuses the result', async t => {
  const { model, drivers, actions, accepted, submit, wait, request } = await setup(t);
  const message = 'Send Sam "Hello"';
  const criterion = { effect: 'send', condition: 'New Hello visible', scope: 'Sam', content: 'Hello', minimum: 'L3' };
  model.classify = response => {
    response.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({
      observationId: 'intent', mode: 'operate', effects: ['send'], criteria: [criterion],
    });
    return response;
  };
  const open = drivers.open;
  drivers.open = async (...args) => {
    const session = await open(...args);
    const page = await session.device.snapshot();
    const row = (id, label, y) => ({
      ...page.controls[0], id, labels: [label], bounds: { x: 10, y, width: 60, height: 16 },
      role: id === 'send' ? 'Button' : 'Text', clickable: id === 'send',
    });
    session.device.snapshot = async () => ({
      ...page, controls: [row('title', 'Sam', 5), row('send', 'Send', 120),
        ...actions.map((_, i) => row('item-' + i, 'Hello', 40 + i * 30))],
    });
    return session;
  };
  model.choose = obs => {
    const ref = id => obs.controls.find(c => c.id === id)?.ref;
    // On the second turn, first mistake the earlier result for completion.
    if (obs.awaitingResult || (actions.length && !obs.lastBlocker))
      return ['finish', { evidence: ref('item-' + (actions.length - 1)), message: 'Hello is visible.' }];
    return ['tap', { target: ref('send') }];
  };
  const first = await wait((await accepted('chat', { message, record: false })).id);
  assert.equal(first.status, 'succeeded', first.reason);
  const { conversationId } = first;
  const response = await request('/api/conversations/' + conversationId);
  const input = { message, record: false, conversationId, conversationETag: response.headers.get('etag') };
  const key = randomUUID();
  const second = await wait((await accepted('chat', input, key)).id);
  assert.equal(second.status, 'succeeded', second.reason);
  assert.equal(second.result.turn, 2);
  assert.equal(second.result.completion.criteria[0].verified, true);
  assert.deepEqual(model.calls.map(c => c.observation.unstartedEffect), ['send', undefined, 'send', 'send', undefined]);
  assert.equal(model.calls[3].observation.lastBlocker.outcome, 'ACTION_NOT_STARTED');
  const retry = await submit('chat', input, key);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).id, second.id);
  assert.deepEqual(actions, ['tap', 'tap']);
});

test('a timed-out like resumes from a visible receipt without review or another tap', async t => {
  const { drivers, actions, wait, accepted, model } = await setup(t);
  const open = drivers.open;
  drivers.open = async (...args) => {
    const session = await open(...args);
    const initial = await session.device.snapshot();
    const resumed = actions.length > 0;
    session.device.snapshot = async () => {
      if (!resumed && actions.length) throw Error('TIME_BUDGET');
      return { ...initial, controls: [{ ...initial.controls[0], id: 'like', labels: [resumed ? '已点赞' : '点赞'] }] };
    };
    return session;
  };
  model.choose = obs => obs.controls[0].label === '已点赞'
    ? ['finish', { evidence: obs.controls[0].ref, message: '已点赞。' }]
    : ['tap', { target: obs.controls[0].ref }];
  const first = await wait((await accepted('chat', { message: '给这个视频点赞', record: false, maxContinuations: 1 })).id);
  assert.equal(first.reason, 'TIME_BUDGET');
  assert.equal(first.result.autoContinuable, true);
  assert.ok(first.result.continuedBy);
  const resumed = await wait(first.result.continuedBy);
  assert.equal(resumed.status, 'succeeded', resumed.reason);
  assert.equal(resumed.result.answer, '已点赞。');
  assert.equal(resumed.result.turn, 2);
  assert.equal(resumed.result.modelUsage.review, 0);
  assert.equal(resumed.result.continuedBy, undefined);
  assert.deepEqual(model.calls.map(call => call.observation.controls[0].label), ['点赞', '已点赞']);
  assert.equal(model.calls[1].observation.resumed.lastAction, 'tap');
  assert.deepEqual(actions, ['tap']);
});

test('recentApps is a model-free step, never a live gesture or a verified foreground claim', async t => {
  const { url, device, actions, submit, accepted, wait, model } = await setup(t, {});
  const step = { action: 'recentApps' };
  assert.equal((await submit('step', { step: { ...step, x: .5 } })).status, 400);
  assert.equal((await submit('step', { step, livePreview: { id: randomUUID(), width: 100, height: 150, frame: 1 } })).status, 400);
  assert.equal((await submit('step', { step, observationId: 'back-' + randomUUID() })).status, 409);
  assert.deepEqual(actions, []);
  const { stdout } = await promisify(execFile)(process.execPath,
    ['dist/cli.js', 'recentApps', '--device', device.id, '--json'], {
      env: { ...process.env, OMU_API_URL: url, OMU_API_TOKEN: secret }, timeout: 15000,
    });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.action, 'recentApps');
  assert.equal(result.foregroundVerified, undefined);
  const recorded = await wait((await accepted('step', { step, recordSkill: true })).id);
  assert.equal(recorded.status, 'succeeded', recorded.reason);
  assert.deepEqual(recorded.result.skillStep, { ...step, inApp: app });
  assert.deepEqual(actions, ['recentApps', 'recentApps']);
  assert.deepEqual(model.calls, []);
});

test('versioned CLI recording round trip and versionless HTTP replay are guarded, private and model-free', async t => {
  const { url, directory, device, actions, submit, accepted, wait, get, model } = await setup(t, {});
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['dist/cli.js', ...args, '--json'], {
      env: { ...process.env, OMU_API_URL: url, OMU_API_TOKEN: secret }, timeout: 15000,
    });
    return JSON.parse(stdout);
  };
  const recording = { platform: 'android', steps: [
    { ...action, inApp: app, reading: { label: 'Settings' } },
    { action: 'check', inApp: app, id: 'done', reading: { label: 'Done' } },
  ] };
  const api = new ApiClient({ baseURL: url, token: secret });
  const chat = await api.json('/api/conversations', { method: 'POST', body: { deviceId: device.id } });
  const etag = (await api.request('/api/conversations/' + chat.id)).headers.get('etag');
  const original = await wait((await accepted('step', { step: action, conversationId: chat.id, conversationETag: etag })).id);
  assert.equal(original.status, 'succeeded', original.reason);
  const file = join(directory, '录制.json');
  const exported = await cli('recording', '--conversation', chat.id, '--output', file);
  assert.equal(exported.stepCount, 1);
  const tape = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(tape.schemaVersion, 1);
  const invalid = join(directory, 'unsupported.json');
  await writeFile(invalid, JSON.stringify({ ...tape, steps: [...tape.steps, { action: 'tap', x: 0, y: 0 }] }));
  await assert.rejects(cli('replay', '--device', device.id, '--recording', invalid),
    error => error.code === 2 && JSON.parse(error.stdout).error === 'UNSAFE_REPLAY_STEP');
  assert.deepEqual(tape.steps, (await get('/api/conversations/' + chat.id + '/recording')).steps);
  await assert.rejects(cli('recording', '--conversation', chat.id, '--output', file));
  const played = await cli('replay', '--device', device.id, '--recording', file);
  assert.equal(played.completedSteps, 1);
  assert.equal(played.status, 'succeeded');
  const key = randomUUID();
  const run = await wait((await accepted('replay', { recording }, key)).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.completedSteps, 2);
  assert.equal((await submit('replay', { recording }, key)).status, 200);
  const wrong = await submit('replay', { recording: { ...recording, platform: 'ios' } });
  assert.equal((await wrong.json()).code, 'RECORDING_PLATFORM_MISMATCH');
  const bad = await submit('replay', { recording: { ...recording, steps: [...recording.steps, { action: 'unknown' }] } });
  assert.equal(bad.status, 422);
  const data = new ApiData(join(directory, 'api'));
  try {
    const row = data.db.prepare('SELECT request,job FROM service_runs WHERE id=?').get(run.id);
    assert.deepEqual(JSON.parse(row.request).input, {});
    assert.deepEqual(JSON.parse(row.job), {});
  } finally { data.close(); }
  assert.deepEqual(actions, ['tap', 'tap', 'tap']);
  assert.equal(model.calls.length, 0);
});

test('cancelling the original run follows the committed link and prevents further continuations', async t => {
  const { drivers, accepted, request, wait } = await setup(t, undefined, { limits: { runHistoryLimit: 1 } });
  const open = drivers.open;
  let opens = 0;
  const gate = Promise.withResolvers();
  drivers.open = async (...args) => {
    const session = await open(...args);
    const index = ++opens;
    session.device.snapshot = async () => {
      if (index > 1) await gate.promise;
      throw Error('TIME_BUDGET');
    };
    return session;
  };
  const root = await accepted('chat', { message: 'Read the page', maxContinuations: 2 });
  try {
    const next = (await wait(root.id)).result.continuedBy;
    assert.ok(next);
    await sleep(1200); // Allow a retention pass while the child holds the device.
    const stop = await request('/api/runs/' + root.id + '/cancel', { method: 'POST' });
    assert.equal((await stop.json()).id, next);
    gate.resolve();
    const child = await wait(next);
    assert.equal(child.status, 'cancelled');
    assert.equal(child.result?.continuedBy, undefined);
  } finally { gate.resolve(); }
});

test('unsafe timeouts and disabled continuations never schedule a following run', async t => {
  const { drivers, accepted, wait } = await setup(t);
  const open = drivers.open;
  let opens = 0;
  drivers.open = async (...args) => {
    opens++;
    const session = await open(...args);
    session.device.snapshot = async () => { throw Error('TIME_BUDGET'); };
    return session;
  };
  for (const input of [{ message: 'Read the screen', maxContinuations: 0 }, { message: 'Delete my draft' }]) {
    const result = await wait((await accepted('chat', input)).id);
    assert.equal(result.reason, 'TIME_BUDGET');
    assert.equal(result.result.continuedBy, undefined);
  }
  assert.equal(opens, 2);
});

test('the actual service deadline resumes safely without jumping queued work', { timeout: 15000 }, async t => {
  const { drivers, accepted, wait, actions, get } = await setup(t);
  const open = drivers.open;
  let delay = true;
  drivers.open = async (...args) => {
    const session = await open(...args);
    if (delay) {
      delay = false;
      session.device.snapshot = async () => {
        await sleep(4000, undefined, { signal: args[3] });
        throw Error('unexpected wait');
      };
    }
    return session;
  };
  const start = () => accepted('chat', { message: 'Read settings', maxContinuations: 1 }, randomUUID(), { timeoutMs: 1000 });
  const first = await wait((await start()).id);
  assert.equal(first.reason, 'TIME_BUDGET');
  assert.ok(first.result.continuedBy);
  const child = await wait(first.result.continuedBy);
  assert.equal(child.status, 'succeeded');
  assert.equal(child.result.turn, 2);
  delay = true;
  const busy = await start();
  const queued = await accepted('capture', {}, randomUUID(), { onBusy: 'queue', startWithinMs: 6000 });
  const paused = await wait(busy.id);
  assert.equal(paused.result.continuedBy, undefined);
  const events = await get('/api/runs/' + busy.id + '/events');
  assert.ok(events.items.some(event => event.data.name === 'continuation.skipped' && event.data.status === 'DEVICE_BUSY'));
  assert.equal((await wait(queued.id)).status, 'succeeded');
  assert.deepEqual(actions, []);
});

test('standalone chat schedules at most two linked safe continuations without a client', async t => {
  const { url, drivers, accepted, get, wait, submit, actions, model } = await setup(t);
  const open = drivers.open;
  let opens = 0;
  drivers.open = async (...args) => {
    const session = await open(...args);
    if (++opens <= 3) session.device.snapshot = async () => { throw Error('TIME_BUDGET'); };
    return session;
  };
  assert.equal((await get('/api/capabilities')).maxContinuations, 2);
  const input = { message: 'Read current page', record: false };
  assert.equal((await submit('chat', { ...input, maxContinuations: 3 })).status, 400);
  const key = randomUUID();
  const root = await accepted('chat', input, key);
  const first = await wait(root.id);
  assert.ok(first.result.continuedBy, JSON.stringify(first));
  const second = await wait(first.result.continuedBy);
  const third = await wait(second.result.continuedBy);
  assert.deepEqual([first, second, third].map(r => [r.status, r.reason, r.result.turn, r.conversationId]),
    [1, 2, 3].map(n => ['failed', 'TIME_BUDGET', n, root.conversationId]));
  assert.equal(third.result.continuedBy, undefined);
  const client = new ApiClient({ baseURL: url, token: secret });
  assert.equal((await client.waitRun(root.id)).id, third.id);
  assert.equal((await client.waitRun(root.id, { followContinuations: false })).id, root.id);
  assert.equal((await (await submit('chat', input, key)).json()).id, root.id);
  assert.equal(opens, 3);
  assert.deepEqual(actions, []);
  const final = await wait((await accepted('chat', input)).id);
  assert.equal(final.status, 'succeeded');
  assert.equal(model.calls.length, 1);
});

test('anti-idle writes require control and cannot escape the authorized device scope', async t => {
  const { directory, get, request, device, drivers } = await setup(t);
  const path = '/api/anti-idle';
  drivers.keepAwake = async (_, signal, report) => {
    report('active');
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  };
  const data = new ApiData(join(directory, 'api'));
  const viewer = data.issueToken('viewer', ['devices:read'], [device.id]);
  const operator = data.issueToken('operator', ['devices:read', 'devices:control'], [device.id]);
  const other = data.issueToken('other', ['devices:read', 'devices:control'], [randomUUID()]);
  data.close();
  const put = (body, grant) => request(path, { method: 'PUT', body, token: grant?.token });
  const change = { deviceId: device.id, mode: 'on' };
  assert.equal((await get('/api/capabilities')).antiIdle, true);
  assert.deepEqual((await get(path)).devices, [{ id: device.id, mode: 'inherit', status: 'off' }]);
  assert.equal((await put(change, viewer)).status, 403);
  assert.equal((await put(change, other)).status, 404);
  assert.deepEqual((await (await request(path, { token: other.token })).json()).devices, []);
  assert.equal((await put({ mode: 'on' }, operator)).status, 403);
  assert.equal((await put({ mode: 'inherit' })).status, 400);
  assert.equal((await put({ mode: 'on', deviceId: '' })).status, 400);
  assert.equal((await put({ mode: 'on', target: 'all' })).status, 400);
  const result = await put(change, operator);
  assert.equal(result.status, 200);
  const saved = checkJsonResponse(result, 'PUT', await result.json());
  assert.equal(saved.canEdit, true);
  assert.equal(saved.canEditGlobal, false);
  assert.equal(saved.enabled, false);
  assert.equal(saved.devices[0].mode, 'on');
  assert.equal((await get(path)).devices[0].status, 'active');
  assert.equal((await put({ mode: 'on' })).status, 200);
  assert.equal((await put({ ...change, mode: 'off' }, operator)).status, 200);
  assert.equal((await get(path)).devices[0].status, 'off');
  assert.equal((await put({ ...change, mode: 'inherit' }, operator)).status, 200);
  assert.equal((await get(path)).devices[0].status, 'active');
});

test('an unlock reply resumes only the last host-reported lock, including before the first checkpoint', async t => {
  const { accepted, wait, request, drivers, actions, model } = await setup(t);
  let lock = 'authentication';
  drivers.screen = { getLockState: async () => ({ power: 'awake', lock }) };
  const message = '打开大众点评，搜索羊肉粉';
  const paused = await wait((await accepted('chat', { message })).id);
  assert.equal(paused.reason, 'DEVICE_AUTH_REQUIRED');
  assert.equal(paused.result.modelCalls, 1);
  const { conversationId } = paused;
  async function reply(message) {
    const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
    return wait((await accepted('chat', { message, conversationId, conversationETag })).id);
  }
  // A stale acknowledgement cannot override a fresh lock check or replace the original goal.
  lock = 'swipe';
  const locked = await reply('已解锁');
  assert.equal(locked.reason, 'DEVICE_LOCKED');
  assert.equal(locked.result.modelCalls, 1);
  lock = 'unlocked';
  const seen = [];
  model.choose = obs => {
    seen.push(obs);
    return ['stop_task', { message: '请解锁手机。' }];
  };
  await reply('已解锁');
  assert.equal(model.dialogue.at(-1).user, message);
  assert.ok(seen[0].resumed);
  assert.equal(seen[0].taskProgress, undefined);
  // Model-authored text alone is not a trusted lock signal.
  await reply('已解锁');
  assert.equal(model.dialogue.at(-1).user, '已解锁');
  assert.equal(seen[1].resumed, undefined);
  assert.deepEqual(actions, []);
});

test('continue after manual navigation gives the model the original request and fresh control state', async t => {
  const { accepted, wait, request, actions, model, afterTap, get } = await setup(t);
  const message = '打开 example.settings，然后只查看夜间模式';
  const seen = [];
  model.choose = (obs, tools) => {
    seen.push({ obs, tools });
    const night = obs.controls.find(c => c.id === 'night');
    return !night ? ['stop_task', { message: '请打开显示设置' }]
      : ['finish', { evidence: night.ref, message: night.checked ? '已开启' : '夜间模式处于关闭状态。' }];
  };
  const paused = await wait((await accepted('chat', { message })).id);
  assert.equal(paused.status, 'failed', paused.reason);
  assert.equal(seen[0].obs.app, app);
  const conversationId = paused.conversationId;
  const path = '/api/conversations/' + conversationId;
  const link = async () => ({ conversationId, conversationETag: (await request(path)).headers.get('etag') });
  afterTap.app = 'example.display';
  afterTap.controls = [{
    id: 'night', labels: ['夜间模式'], role: 'android.widget.Switch', checked: false,
    bounds: { x: 10, y: 40, width: 60, height: 20 }, enabled: true, clickable: true, editable: false,
    focused: false, secret: false,
  }];
  const manual = await wait((await accepted('step', { step: action, ...await link() })).id);
  assert.equal(manual.status, 'succeeded', manual.reason);
  const resumed = await wait((await accepted('chat', { message: '继续', ...await link() })).id);
  assert.equal(resumed.status, 'succeeded', resumed.reason);
  assert.equal(resumed.result.answer, '夜间模式处于关闭状态。');
  assert.equal(model.dialogue.at(-1).user, message);
  assert.equal(seen.length, 2);
  assert.ok(seen[1].obs.resumed);
  assert.equal(seen[1].tools.some(t => t.function.name === 'tap'), true);
  assert.equal(seen[1].obs.taskProgress, undefined);
  assert.deepEqual(actions, ['tap']);
  const recording = await get(path + '/recording');
  assert.deepEqual(recording.steps.map(s => s.action), ['tap', 'check']);
  assert.equal(recording.steps.at(-1).reading.checked, false);
});

test('retired scripts, manifests, token scopes and run kinds cannot reach a device', async t => {
  const { request, submit, directory, actions } = await setup(t);
  const id = randomUUID();
  for (const path of ['/api/skills', '/api/scripts', '/api/scripts/' + id, '/api/scripts/' + id + '/content'])
    assert.equal((await request(path)).status, 404);
  assert.equal((await request('/api/scripts', { method: 'POST', body: { script: scope } })).status, 404);
  assert.equal((await request('/api/runs?view=scripts')).status, 400);
  for (const input of [{ script: scope }, { scriptId: id }, { skillId: 'demo', skillVersion: 1 }]) {
    assert.equal((await submit('script', input)).status, 400);
    assert.equal((await submit('step', { step: action, ...input })).status, 400);
  }
  const data = new ApiData(join(directory, 'api'));
  try {
    for (const permission of ['scripts:read', 'scripts:write'])
      assert.throws(() => data.issueToken('user', [permission], ['*']));
    assert.equal(data.db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('api_scripts','service_confirmed_steps')").get(), undefined);
  } finally { data.close(); }
  assert.deepEqual(actions, []);
});

test('chat keeps earlier dialogue beyond 16 messages and 18 KB only for a long-context profile', async (t) => {
  const { accepted, wait, request, model } = await setup(t, { default: { contextTokens: 1_000_000 }, standard: {} });
  const history = [];
  let conversationId;
  const chat = async (message, modelProfile = 'standard') => {
    const input = { message, modelProfile, record: false };
    if (conversationId) {
      const response = await request('/api/conversations/' + conversationId);
      input.conversationId = (await response.json()).id;
      input.conversationETag = response.headers.get('etag');
    }
    const run = await wait((await accepted('chat', input)).id);
    assert.equal(run.status, 'succeeded', run.reason);
    conversationId = run.conversationId;
    history.push({ user: message, assistant: 'Settings visible.' });
  };
  for (let i = 0; i < 9; i++) await chat(('Read settings ' + i).padEnd(1900, 'x'));
  await chat('Read again');
  assert.deepEqual(model.dialogue, [...history.slice(-9, -1), { user: 'Read again' }]);
  await chat('读'.repeat(1900));
  assert.ok(model.dialogue.length < 9);
  assert.ok(Buffer.byteLength(JSON.stringify(model.dialogue)) <= 18_000);

  assert.ok(Buffer.byteLength(JSON.stringify(history)) > 18_000);
  await chat('Summarize', 'default');
  assert.deepEqual(model.dialogue, [...history.slice(0, -1), { user: 'Summarize' }]);
});

function bookstoreResults(afterTap, query = '书店', titles = ['东街书店', '西街书店']) {
  const row = (title, y, rating) => `<node package="${app}" class="android.widget.FrameLayout" bounds="[0,${y}][100,${y + 42}]">
    <node package="${app}" class="android.widget.TextView" resource-id="result_title" text="${title}" bounds="[18,${y}][96,${y + 12}]"/>
    <node package="${app}" class="android.widget.TextView" resource-id="rating" text="${rating}" bounds="[18,${y + 17}][45,${y + 28}]"/>
  </node>`;
  const layout = `<hierarchy>
    <node package="${app}" class="android.widget.TextView" resource-id="search_keyword" text="${query}" bounds="[10,8][70,22]"/>
    <node package="${app}" class="android.widget.ListView" resource-id="results_list" bounds="[0,34][100,148]">
      ${row(titles[0], 43, '4.2')}${row(titles[1], 91, '4.3')}
    </node>
  </hierarchy>`;
  Object.assign(afterTap, { layout, controls: xmlControls('android', layout, app, 100, 150), window: 'results' });
  return titles;
}

function answerFromRows(obs) {
  const titles = obs.controls.filter(c => c.id === 'result_title');
  return ['finish', { evidence: titles[0]?.ref ?? 'foreground', message: JSON.stringify(titles.map(c => c.label)) }];
}

test('chat sends numbered, scoped and compound searches to the model with a live observation', async t => {
  const { accepted, wait, afterTap, model, actions } = await setup(t);
  const titles = bookstoreResults(afterTap);
  assert.equal((await wait((await accepted('step', { step: action })).id)).status, 'succeeded');
  const requests = [
    '搜索书店，列出前两家店铺的名称，返回 JSON 列表',
    '在微信视频号搜书店，告诉我前 2 条视频的主题',
    '在当前应用查「地铁5号线」，按评分排序，跳过已关门的店铺',
    'Show me the first two shops rated above 4.2 and include the ratings.',
  ];
  const blocker = '当前页面无法核实搜索范围。';
  for (const [index, message] of requests.entries()) {
    model.choose = index === 0 ? answerFromRows : () => ['stop_task', { message: blocker }];
    const run = await wait((await accepted('chat', { message, record: false })).id);
    assert.equal(run.result.modelCalls, 2);
    assert.equal(model.calls.length, index + 1);
    const { dialogue, observation, names } = model.calls.at(-1);
    assert.deepEqual(dialogue, [{ user: message }]);
    assert.equal(observation.app, app);
    assert.ok(observation.controls.some(c => c.label === titles[0]));
    assert.equal(observation.rankedSearch, undefined);
    assert.equal(observation.taskProgress, undefined);
    assert.ok(names.includes('finish') && names.includes('stop_task'));
    assert.ok(!names.includes('ranked_search') && !names.includes('other_task'));
    assert.equal(run.status, index === 0 ? 'succeeded' : 'failed', run.reason);
    assert.equal(run.result.answer, index === 0 ? JSON.stringify(titles) : blocker);
    assert.equal(run.result.replyRequested, false);
    if (index) assert.equal(run.reason, 'MODEL_STOPPED');
  }
  assert.deepEqual(actions, ['tap']);
});

test('HTTP preserves dialogue, JSON output and idempotency without an automatic search or swipe', async t => {
  const { accepted, submit, request, wait, afterTap, actions, model } = await setup(t);
  const query = '书店';
  const message = `去 ${app} 搜一下「${query}」，把排在最前面的 2 家叫什么按顺序给我，做成 JSON 数组`;
  const collection = { app, query, limit: 2 };
  for (const invalid of [{}, { collection }, { message, collection }])
    assert.equal((await submit('chat', invalid)).status, 400);
  assert.deepEqual(actions, []);
  const history = 'Read this screen for the previous task';
  const prior = await wait((await accepted('chat', { message: history, record: false })).id);
  assert.equal(prior.status, 'succeeded', prior.reason);
  const { conversationId } = prior;
  const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
  const input = { message, record: false, conversationId, conversationETag };
  const titles = bookstoreResults(afterTap, query);
  await wait((await accepted('step', { step: action })).id);
  model.choose = answerFromRows;
  const key = randomUUID();
  const first = await accepted('chat', input, key);
  const run = await wait(first.id);
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  assert.equal(run.result.modelCalls, 2);
  assert.equal(run.result.confirmedStepCount, 0);
  assert.equal(run.result.partialItems, undefined);
  assert.deepEqual(JSON.parse(run.result.answer), titles);
  const replay = await submit('chat', input, key);
  assert.equal(replay.status, 200);
  assert.equal(checkJsonResponse(replay, 'POST', await replay.json()).id, first.id);
  assert.equal((await submit('chat', { ...input, message: message.replace('2', '3') }, key)).status, 409);
  assert.deepEqual(actions, ['tap']);
  assert.equal(model.calls.length, 2);
  assert.deepEqual(model.dialogue, [{ user: history, assistant: prior.result.answer }, { user: message }]);
});

test('an unlock reply resumes a numbered request without a separate planning round', async t => {
  const { accepted, request, wait, afterTap, drivers, model } = await setup(t);
  const query = '书店';
  const message = `在 ${app} 搜索${query}，告诉我前 2 家的店名`;
  const titles = bookstoreResults(afterTap, query);
  await wait((await accepted('step', { step: action })).id);
  let lock = 'authentication';
  drivers.screen = { getLockState: async () => ({ power: 'awake', lock }) };
  const paused = await wait((await accepted('chat', { message })).id);
  assert.equal(paused.reason, 'DEVICE_AUTH_REQUIRED');
  assert.equal(paused.result.modelCalls, 1);
  assert.deepEqual(model.calls, []);
  const { conversationId } = paused;
  const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
  lock = 'unlocked';
  model.choose = answerFromRows;
  const last = await wait((await accepted('chat', { message: '已解锁', conversationId, conversationETag })).id);
  assert.equal(last.status, 'succeeded', JSON.stringify(last));
  assert.deepEqual(JSON.parse(last.result.answer), titles);
  assert.equal(last.result.modelCalls, 2);
  assert.equal(model.calls.length, 1);
  assert.ok(model.calls[0].observation.resumed);
  assert.deepEqual(model.dialogue.at(-1), { user: message });
});

for (const message of ['返回桌面', '关闭微信']) test('workbench Home restores a read-mode checkpoint on a moving video for ' + message, async t => {
  const { directory, accepted, wait, submit, get, drivers, device, model, image } = await setup(t, {});
  const grant = { subject: 'local-admin', permissions: ['*'], devices: ['*'] };
  const data = new ApiData(join(directory, 'api'));
  const previous = mode => {
    const runId = randomUUID();
    const { id, turn } = data.beginConversation(grant, { kind: 'chat', input: { message } }, device, runId);
    data.checkpoint(id, runId, { request: message, constraints: { mode }, review: false });
    data.completeConversation({ id, runId, turn, status: 'failed', reason: 'MODEL_STOPPED' });
    return { message: '继续', conversationId: id, conversationETag: data.getConversation(grant, id).etag };
  };
  const allowed = previous('read'), denied = previous('observe');
  data.close();
  let reads = 0, home = 0;
  const open = drivers.open;
  drivers.open = async (target, dispatch, ...args) => {
    const session = await open(target, dispatch, ...args);
    const base = { width: 100, height: 150, rotation: 0, controls: [] };
    session.device.snapshot = async () => home ? { ...base, app: 'test.launcher', window: 'home' } :
      verifiedAndroidVisualView({ ...base, app: 'com.tencent.mm', window: '.plugin.finder.ui.FinderHomeAffinityUI',
        windowIdentity: 'video', visualEditorInactive: true }, 'frame-' + ++reads, image);
    session.device.goHome = async () => {
      await dispatch('goHome', async () => { home++; });
      return 'test.launcher';
    };
    session.device.foregroundApp = async () => home ? 'test.launcher' : 'com.tencent.mm';
    return session;
  };
  assert.equal((await submit('chat', { message, constraints: { mode: 'observe' } })).status, 422);
  const blocked = await wait((await accepted('chat', denied)).id);
  assert.equal(blocked.reason, 'ACTION_NOT_AUTHORIZED');
  assert.equal(home, 0);
  const run = await wait((await accepted('chat', allowed, randomUUID(), { preview: true })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.answer, message === '返回桌面' ? '已返回手机桌面。' :
    '已将微信退到后台，并确认已返回手机桌面。未强制停止应用。');
  assert.equal(run.result.confirmedStepCount, 1);
  assert.equal(run.result.modelCalls, 0);
  assert.equal(run.result.frame.app, 'test.launcher');
  assert.equal(home, 1);
  assert.deepEqual(model.calls, []);
  assert.deepEqual((await get('/api/conversations/' + allowed.conversationId + '/recording')).steps,
    [{ action: 'goHome', inApp: 'com.tencent.mm' }]);
});

test('resuming an older ranked collection gives the model the saved findings without running its old route', async t => {
  const { directory, accepted, wait, model, actions, device } = await setup(t);
  const message = `在 ${app} 搜索书店，按顺序给我前 3 家的名称`;
  const title = '旧页书店';
  const grant = { subject: 'local-admin', permissions: ['*'], devices: ['*'] };
  const data = new ApiData(join(directory, 'api'));
  let conversationId, conversationETag;
  try {
    const runId = randomUUID();
    const { id, turn } = data.beginConversation(grant, { kind: 'chat', input: { message } }, device, runId);
    data.checkpoint(id, runId, {
      request: message, collection: { app, query: '书店', limit: 3 }, review: false,
      goals: { completed: [], remaining: ['搜索「书店」'], readings: [],
        findings: { kind: 'items', app, items: [{ title, details: [], reviews: [] }] } },
    });
    data.completeConversation({ id, runId, turn, status: 'failed', reason: 'TIME_BUDGET', answer: '时间已用完。' });
    conversationId = id;
    conversationETag = data.getConversation(grant, id).etag;
  } finally { data.close(); }
  model.choose = () => ['stop_task', { message: '当前在设置页，是否继续？' }];
  const resumed = await wait((await accepted('chat', { message: '继续', conversationId, conversationETag })).id);
  assert.equal(resumed.status, 'failed');
  assert.equal(resumed.result.replyRequested, false);
  assert.equal(model.calls.length, 1);
  assert.equal(model.dialogue.at(-1).user, message);
  assert.ok(JSON.stringify(model.calls[0].observation).includes(title));
  assert.deepEqual(actions, []);
});

test('optional save_item calls preserve screen references and never replace the model answer', async t => {
  const { accepted, wait, model, afterTap, actions } = await setup(t);
  const [title] = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  const answer = `第一家是${title}，评分为 4.2。`;
  model.choose = obs => {
    if (obs.evidence) return ['verify_goal', { delivery: 'included', state: 'complete', cited: ['f1'], expected: 1 }];
    const target = obs.controls.find(c => c.label === title).ref;
    const rating = obs.controls.find(c => c.label === '4.2').ref;
    return model.calls.length === 1
      ? ['save_item', { target, details: [rating] }]
      : ['finish', { evidence: target, message: answer }];
  };
  const run = await wait((await accepted('chat', { message: '记录第一家店和评分，告诉我结果' })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.modelCalls, 4);
  assert.deepEqual(model.calls.at(-1).names, ['verify_goal']);
  assert.deepEqual(run.result.completion, { state: 'complete', method: 'review', expected: 1, cited: ['f1'] });
  assert.deepEqual(run.result.evidence[0].fields, [{ source: 'native', value: title }, { source: 'native', value: '4.2' }]);
  assert.deepEqual(run.result.items, [{ title, details: ['4.2'], reviews: [] }]);
  assert.equal(run.result.answer, answer);
  assert.deepEqual(actions, ['tap']);
});

test('HTTP chat repairs a rejected finish in the same run without lowering the planned count', async t => {
  const { accepted, wait, model, afterTap, actions, get } = await setup(t);
  const titles = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  const message = '按顺序列出两个不同的名称';
  model.choose = (obs, tools) => {
    const names = tools.map(t => t.function.name);
    if (names.includes('plan_goal')) return ['plan_goal', {
      objectives: 'Collect both entries in order', strategy: 'Read the first row', expected: 2,
    }];
    if (names.includes('replan_goal')) return ['replan_goal', {
      decision: 'continue', objectives: 'Collect the missing entry', strategy: 'Inspect the other row', expected: 1,
    }];
    if (names.includes('verify_goal')) return ['verify_goal', {
      delivery: 'included', state: 'complete', expected: 1, cited: obs.evidence.map(e => e.id),
    }];
    const i = obs.goalPlan?.replans ?? 0;
    const target = obs.controls.find(c => c.label === titles[i]).ref;
    return obs.savedNotes.length === i ? ['save_item', { target }] :
      ['finish', { evidence: target, message: obs.savedNotes.join(', ') }];
  };
  const run = await wait((await accepted('chat', { message, record: false })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.replans, 1);
  assert.equal(run.result.modelCalls, 9);
  assert.equal(run.result.completion.expected, 2);
  assert.deepEqual(run.result.completion.cited, ['f1', 'f2']);
  assert.equal(run.result.answer, titles.join(', '));
  assert.deepEqual(actions, ['tap']);
  const repair = model.calls.find(c => c.names.includes('replan_goal'));
  assert.deepEqual(repair.names, ['replan_goal']);
  assert.equal(repair.observation.request, message);
  assert.equal(repair.observation.completion.state, 'partial');
  const events = await get('/api/runs/' + run.id + '/events');
  assert.deepEqual(events.items.filter(e => ['planned', 'replanned'].includes(e.data.status))
    .map(e => e.data.status), ['planned', 'replanned']);
});

test('review rejects missing fields and fabricated citations without losing the collected record', async t => {
  const { accepted, wait, model, afterTap, actions } = await setup(t);
  const [title] = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  for (const invalid of [false, true]) {
    let saved = false;
    model.choose = obs => {
      if (obs.completion) return ['replan_goal', { decision: 'stop' }];
      if (obs.evidence) return ['verify_goal', invalid
        ? { delivery: 'included', state: 'complete', expected: 1, cited: ['made-up'] }
        : { delivery: 'included', state: 'partial', expected: 1, cited: ['f1'], missing: '缺少评分' }];
      const target = obs.controls.find(c => c.label === title).ref;
      if (saved) return ['finish', { evidence: target, message: '全部核实' }];
      saved = true;
      return ['save_item', { target }];
    };
    const run = await wait((await accepted('chat', { message: '列出名称和评分', record: false })).id);
    assert.equal(run.status, 'failed');
    assert.equal(run.reason, invalid ? 'GOAL_UNVERIFIED' : 'GOAL_INCOMPLETE');
    assert.equal(run.result.completion.state, invalid ? 'unverified' : 'partial');
    assert.equal(run.result.partialItems[0].title, title);
    assert.equal(run.result.items, undefined);
    assert.notEqual(run.result.answer, '全部核实');
    assert.equal(run.result.modelCalls, invalid ? 4 : 5);
    assert.deepEqual(model.calls.at(-1).names, [invalid ? 'verify_goal' : 'replan_goal']);
  }
  assert.deepEqual(actions, ['tap']);
});

test('the model can report a short result set without the host retrying for the requested count', async t => {
  const { accepted, wait, afterTap, model, actions } = await setup(t);
  const titles = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  const message = `在 ${app} 搜索书店，按顺序给我前 3 家的名称`;
  const answer = `当前页面仅显示两家：${titles.join('、')}。`;
  model.choose = obs => obs.completion ? ['replan_goal', { decision: 'stop' }]
    : ['finish', { evidence: obs.controls[0].ref, completion: 'partial', missing: '第三家', message: answer }];
  const run = await wait((await accepted('chat', { message })).id);
  assert.equal(run.status, 'failed');
  assert.equal(run.reason, 'GOAL_INCOMPLETE');
  assert.deepEqual(run.result.completion, { state: 'partial', method: 'direct', missing: '第三家' });
  assert.equal(run.result.modelCalls, 3);
  assert.equal(run.result.answer, answer);
  assert.deepEqual(actions, ['tap']);
});

test('the model can choose to wait and recheck the page before reporting a numbered search', async t => {
  const { accepted, wait, model, actions, afterTap } = await setup(t);
  const titles = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  model.choose = obs => model.calls.length === 1 ? ['wait', {}] : answerFromRows(obs);
  const message = `在 ${app} 搜索书店，列出前 2 家店名，返回 JSON 数组`;
  const run = await wait((await accepted('chat', { message })).id);
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  assert.equal(run.result.modelCalls, 3);
  assert.deepEqual(JSON.parse(run.result.answer), titles);
  assert.deepEqual(actions, ['tap']);
  assert.notEqual(model.calls[0].observation.observationId, model.calls[1].observation.observationId);
});

test('capture can request icons without requiring a configured SDK', async (t) => {
  const python = process.env.OMU_ICONLENS_PYTHON;
  delete process.env.OMU_ICONLENS_PYTHON;
  t.after(() => { if (python !== undefined) process.env.OMU_ICONLENS_PYTHON = python; });
  const { accepted, wait } = await setup(t);
  const capture = await wait((await accepted('capture', { includeIcons: true, includeRefs: true })).id);
  assert.equal(capture.status, 'succeeded', capture.reason);
  assert.ok(capture.result.observationId);
  assert.equal(capture.result.iconStatus, 'disabled');
  assert.deepEqual(capture.result.icons, []);
});

test('before_task seals one downloadable MP4 per chat on success or failure', async t => {
  const { accepted, wait, drivers, request, submit, model } = await setup(t);
  const starts = [];
  drivers.recordScreen = async function* (_, signal, audio) {
    starts.push(model.calls.length);
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const screenRecording = { durationSeconds: 45, audio: false, startPolicy: 'before_task' };
  const input = { message: 'Inspect this screen', record: false, screenRecording };
  for (const limit of [1, 10]) {
    const before = model.calls.length;
    const run = await wait((await accepted('chat', { ...input, maxModelCalls: limit })).id);
    assert.equal(run.status, limit === 1 ? 'failed' : 'succeeded', JSON.stringify(run.result));
    if (limit === 1) assert.equal(run.reason, 'MODEL_CALL_BUDGET');
    assert.equal(starts.at(-1), before);
    const video = run.result.screenRecording;
    assert.equal(video.status, 'completed', JSON.stringify(video));
    const file = await request(video.downloadUrl);
    assert.equal(file.status, 200);
    assert.equal((await file.arrayBuffer()).byteLength, video.sizeBytes);
  }
  assert.equal(starts.length, 2);
  for (const change of [{ mode: 'live' }, { startPolicy: 'immediate' }, { startPolicy: 'on_target' }])
    assert.equal((await submit('chat', { ...input, screenRecording: { ...screenRecording, ...change } })).status, 422);
});

test('before_task finalizes on cancellation and deadline without restarting the encoder', async t => {
  const { accepted, wait, request, drivers, device } = await setup(t);
  const open = drivers.open;
  drivers.open = async (...args) => {
    const opened = await open(...args);
    const snapshot = opened.device.snapshot;
    opened.device.snapshot = async () => { await sleep(1250); return snapshot(); };
    return opened;
  };
  let starts = 0;
  drivers.recordScreen = async function* (_, signal, audio) {
    starts++;
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const input = { message: 'Inspect this screen', maxContinuations: 0,
    screenRecording: { durationSeconds: 30, audio: false, startPolicy: 'before_task' } };
  for (const cancel of [true, false]) {
    const { id } = await accepted('chat', input, randomUUID(), { timeoutMs: cancel ? 10000 : 650 });
    if (cancel) {
      const deadline = AbortSignal.timeout(5000);
      while (!(await (await request('/api/recordings?deviceId=' + device.id)).json()).items.some(item => item.status === 'recording'))
        await sleep(20, undefined, { signal: deadline });
      assert.equal((await request('/api/runs/' + id + '/cancel', { method: 'POST' })).status, 202);
    }
    const run = await wait(id);
    assert.equal(run.status, cancel ? 'cancelled' : 'failed');
    assert.equal(run.result.conversationId, run.conversationId);
    assert.equal(run.result.turn, 1);
    assert.ok(Number.isSafeInteger(run.result.modelCalls));
    assert.equal(run.result.screenRecording.status, 'completed');
    assert.ok(run.result.screenRecording.sizeBytes > 0);
  }
  assert.equal(starts, 2);
});

test('agent recording starts once after the last verified checkpoint and never after failure', async t => {
  const { accepted, wait, drivers, request, actions, model } = await setup(t);
  const starts = [];
  drivers.recordScreen = async function* (_, signal, audio) {
    starts.push({ audio, actions: actions.slice() });
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const task = {
    schemaVersion: 1, id: 'test.record', goal: 'Open settings', apps: [app],
    actions: [{ name: 'open', app, step: action }],
    checkpoints: [{ name: 'done', app, target: { id: 'done' }, afterAction: 'open' }],
  };
  const input = { task, screenRecording: { durationSeconds: 7200, audio: false } };
  const run = await wait((await accepted('agent', input)).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.screenRecording.status, 'recording');
  assert.equal(run.result.screenRecording.durationSeconds, 7200);
  assert.deepEqual(starts, [{ audio: false, actions: ['tap'] }]);
  const stop = await request('/api/recordings/' + run.result.screenRecording.id + '/stop', { method: 'POST' });
  assert.equal(checkJsonResponse(stop, 'POST', await stop.json()).status, 'completed');
  model.choose = () => ['act', { action: 'unknown' }];
  const failed = await wait((await accepted('agent', input)).id);
  assert.equal(failed.status, 'failed');
  assert.equal(starts.length, 1);
});

test('chat delegates only the navigation goal to the model and attaches a recording receipt', async t => {
  const { accepted, wait, drivers, model } = await setup(t);
  drivers.recordScreen = async function* (_, signal, audio) {
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const chat = await wait((await accepted('chat', { message: '打开设置，录屏 5 分钟' })).id);
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(chat.result.screenRecording.durationSeconds, 300);
  assert.ok(model.calls.length > 0);
  assert.doesNotMatch(JSON.stringify(model.calls), /录屏/);
  assert.match(chat.result.answer, /已开始录屏/);
  const list = await wait((await accepted('chat', { message: '录屏列表' })).id);
  assert.equal(list.result.screenRecordings[0].id, chat.result.screenRecording.id);
});

const channelRecording = '打开视频号，搜索 DeepSeek，把第一个视频录制下来';
function recordingScope(recording, recordingTarget) {
  return response => {
    const fn = response.choices[0].message.tool_calls[0].function;
    fn.arguments = JSON.stringify({ ...JSON.parse(fn.arguments), recording, recordingTarget });
    return response;
  };
}

test('a compound search and recording reserves the device, verifies navigation and starts one video exactly once', async t => {
  const { model, drivers, accepted, submit, wait, actions, blockUntil, afterTap, request } = await setup(t);
  const gate = Promise.withResolvers();
  blockUntil(gate.promise);
  const marker = (id, label, y) => ({ id, role: 'Text', labels: [label], enabled: true, clickable: false,
    bounds: { x: 10, y, width: 80, height: 10 }, editable: false, focused: false, secret: false });
  Object.assign(afterTap, { app: 'com.tencent.mm', window: 'player', windowIdentity: 'active',
    controls: [marker('video_title', 'DeepSeek', 20), marker('timer', '00:00 / 00:20', 100)] });
  model.classify = recordingScope('video', '第一个视频');
  model.choose = obs => obs.app === afterTap.app
    ? ['finish', { evidence: obs.controls[0].ref, message: 'DeepSeek 视频播放器已打开。' }]
    : ['tap', { target: obs.controls?.[0]?.ref }];
  const starts = [];
  drivers.recordScreen = async function* (_, signal, audio) {
    starts.push({ audio, actions: actions.slice() });
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const key = randomUUID();
  const input = { message: channelRecording };
  const run = await accepted('chat', input, key);
  try {
    const queued = await submit('capture', {}, randomUUID(), { onBusy: 'queue', startWithinMs: 5000 });
    assert.equal(queued.status, 409);
    assert.match(await queued.text(), /RECORDING_BUSY/);
    assert.deepEqual(starts, []);
  } finally {
    gate.resolve();
  }
  const chat = await wait(run.id);
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(chat.result.modelUsage.intent, 1);
  assert.equal(chat.result.modelCalls, 3);
  assert.equal(chat.result.modelUsage.review, 0);
  assert.equal(chat.result.completion.method, 'direct');
  assert.ok(!model.calls.some(call => call.names.includes('verify_goal')));
  assert.equal(chat.result.screenRecording.mode, 'video');
  assert.equal(chat.result.screenRecording.count, 1);
  assert.equal(chat.result.screenRecording.fromStart, true);
  assert.equal(chat.result.screenRecording.durationSeconds, 1800);
  const repeated = await submit('chat', input, key);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).id, run.id);
  assert.deepEqual(starts, [{ audio: true, actions: ['tap'] }]);
  assert.match(JSON.stringify(model.calls[0].dialogue), /搜索 DeepSeek，打开第一个视频并确认播放器可见/);
  assert.doesNotMatch(JSON.stringify(model.calls[0].dialogue), /录制/);
  const stopped = await request('/api/recordings/' + chat.result.screenRecording.id + '/stop', { method: 'POST' });
  assert.equal(stopped.status, 200);
});

test('recording inference cannot bypass permissions, missing model fields, scope or failed navigation', async t => {
  const { accepted, wait, model, actions, device, directory, submit, request, drivers } = await setup(t);
  const data = new ApiData(join(directory, 'api'));
  const { token } = data.issueToken('chat', ['devices:read', 'runs:read', 'runs:submit', 'conversations:write'], [device.id]);
  data.close();
  const input = { message: channelRecording };
  const reject = await request('/api/runs', {
    method: 'POST', token, headers: { 'Idempotency-Key': randomUUID() }, body: { kind: 'chat', deviceId: device.id, input },
  });
  assert.equal(reject.status, 403);
  assert.equal((await submit('chat', { ...input, constraints: { mode: 'observe' } })).status, 422);
  let started = false;
  drivers.recordScreen = async function* () { started = true; throw Error('UNEXPECTED_RECORDING'); };
  for (const [scope, code] of [
    [undefined, 'INVALID_ACTION_INTENT'], [recordingScope('none', ''), 'RECORDING_INTENT_UNVERIFIED'],
    [recordingScope('live', '第一个视频'), 'RECORDING_INTENT_UNVERIFIED'],
    [recordingScope('video', '第三个视频'), 'RECORDING_INTENT_UNVERIFIED'],
  ]) {
    model.classify = scope;
    const failed = await wait((await accepted('chat', input)).id);
    assert.equal(failed.reason, code);
    assert.equal(failed.result.modelCalls, 1);
    assert.equal(failed.result.screenRecording, undefined);
  }
  assert.equal(model.calls.length, 0);
  model.classify = recordingScope('video', '第一个视频');
  model.choose = () => ['stop_task', { message: '无法确认播放器' }];
  const failed = await wait((await accepted('chat', input)).id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result.screenRecording, undefined);
  for (const [completion, reason] of [['partial', 'GOAL_INCOMPLETE'], ['unverified', 'GOAL_UNVERIFIED']]) {
    model.choose = (obs, tools) => {
      if (tools[0].function.name === 'replan_goal') return ['replan_goal', { decision: 'stop' }];
      return ['finish', { evidence: obs.controls?.[0]?.ref, message: '只看到了推荐页。', completion, missing: '尚未确认播放器' }];
    };
    const premature = await wait((await accepted('chat', input)).id);
    assert.equal(premature.status, 'failed');
    assert.equal(premature.reason, reason);
    assert.equal(premature.result.completion.method, 'direct');
    assert.equal(premature.result.completion.state, completion);
    assert.equal(premature.result.screenRecording, undefined);
  }
  model.choose = (_, tools) => {
    if (tools[0].function.name === 'replan_goal') return ['replan_goal', { decision: 'stop' }];
    return ['finish', { evidence: 'foreground', message: '视频号在前台。' }];
  };
  const appOnly = await wait((await accepted('chat', input)).id);
  assert.equal(appOnly.reason, 'GOAL_UNVERIFIED');
  assert.equal(appOnly.result.screenRecording, undefined);
  assert.ok(!model.calls.some(call => call.names.includes('verify_goal')));
  assert.equal(started, false);
  assert.deepEqual(actions, []);
});

test('a manual unlock reply cannot revive a previous recording grant or complete navigation alone', async t => {
  const { drivers, accepted, wait, request, model, actions } = await setup(t);
  model.classify = recordingScope('video', '第一个视频');
  let lock = 'authentication';
  drivers.screen = { getLockState: async () => ({ power: 'awake', lock }) };
  const paused = await wait((await accepted('chat', { message: channelRecording })).id);
  assert.equal(paused.reason, 'DEVICE_AUTH_REQUIRED');
  lock = 'unlocked';
  const { conversationId } = paused;
  const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
  const resumed = await wait((await accepted('chat', { conversationId, conversationETag, message: '已解锁' })).id);
  assert.equal(resumed.reason, 'RECORDING_INTENT_UNVERIFIED');
  assert.equal(resumed.result.modelCalls, 0);
  assert.match(resumed.result.answer, /录屏/);
  assert.equal(resumed.result.screenRecording, undefined);
  assert.equal(model.calls.length, 0);
  assert.deepEqual(actions, []);
});

test('automatic continuation carries a validated recording and starts it from direct navigation evidence', async t => {
  const { drivers, accepted, wait, request, model } = await setup(t);
  const open = drivers.open;
  let classifications = 0, starts = 0;
  model.classify = response => ++classifications === 1 ? recordingScope('timed', '当前屏幕')(response) : response;
  model.choose = obs => ['finish', { evidence: obs.controls?.[0]?.ref, message: '已打开设置。' }];
  drivers.open = async (...args) => {
    const session = await open(...args);
    if (!classifications) session.device.snapshot = async () => { throw Error('TIME_BUDGET'); };
    return session;
  };
  drivers.recordScreen = async function* (_, signal, audio) {
    starts++;
    yield* recordingPackets(audio);
    await sleep(15000, undefined, { signal });
  };
  const paused = await wait((await accepted('chat', {
    message: '打开设置，把当前屏幕静音录制30秒', maxContinuations: 1,
  })).id);
  assert.equal(paused.reason, 'TIME_BUDGET');
  const resumed = await wait(paused.result.continuedBy);
  assert.equal(resumed.status, 'succeeded', resumed.reason);
  assert.equal(resumed.result.completion.method, 'direct');
  assert.equal(resumed.result.modelUsage.review, 0);
  assert.ok(!model.calls.some(call => call.names.includes('verify_goal')));
  assert.equal(resumed.result.screenRecording.durationSeconds, 30);
  assert.equal(resumed.result.screenRecording.audio, false);
  assert.equal(starts, 1);
  assert.equal((await request('/api/recordings/' + resumed.result.screenRecording.id + '/stop', { method: 'POST' })).status, 200);
});

test('HTTP drives the shared device, conversation and agent services without Desktop', async (t) => {
  const client = await setup(t);
  const { request, get, accepted, wait, image, device, actions } = client;
  const unauth = await request('/api/devices', { token: '' });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('content-type'), 'application/problem+json');
  assert.equal((await get('/openapi.json')).openapi, '3.1.2');
  assert.equal((await get('/readyz')).status, 'ok');
  assert.equal((await get('/api/devices/' + device.id)).state, 'available');

  const capture = await wait((await accepted('capture', { includeLayout: true })).id);
  assert.equal(capture.status, 'succeeded', capture.reason);
  assert.ok(capture.result.observationId);
  assert.equal(capture.result.actionWidth, 100);
  const png = await request(capture.artifacts.find((artifact) => artifact.kind === 'screenshot').url);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), image);
  assert.equal((await wait((await accepted('diagnose', {})).id)).result.controllable, true);

  const contact = await wait((await accepted('step', {
    step: { action: 'tap', x: 0.2, y: 0.4 }, observationId: capture.result.observationId,
  })).id);
  assert.equal(contact.status, 'succeeded', contact.reason);
  const oldCapture = await wait((await accepted('step', {
    step: { action: 'tap', x: 0.2, y: 0.4 }, observationId: capture.result.observationId,
  })).id);
  assert.equal(oldCapture.reason, 'STALE_OBSERVATION');
  assert.deepEqual(actions, ['tap']);

  const key = randomUUID();
  const original = await accepted('chat', { message: 'Read the settings screen' }, key);
  const chat = await wait(original.id);
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(chat.result.answer, 'Settings visible.');
  const repeated = await client.submit('chat', { message: 'Read the settings screen' }, key);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).id, chat.id);
  const conflict = await client.submit('chat', { message: 'Different instruction' }, key);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'IDEMPOTENCY_CONFLICT');
  const conversation = '/api/conversations/' + chat.conversationId;
  assert.equal((await get(conversation + '/messages')).items.length, 2);
  const exported = await get(conversation + '/recording');
  assert.equal(exported.platform, 'android');
  assert.equal(exported.steps[0].action, 'check');
  const demo = await wait((await accepted('step', { step: action, recordSkill: true })).id);
  assert.equal(demo.result.skillStep.action, 'tap');
  assert.deepEqual(demo.artifacts, []);

  assert.ok(chat.artifacts.every(item => item.kind !== 'recording'));

  const task = {
    schemaVersion: 1, id: 'test.settings', goal: 'Open settings', apps: [app],
    actions: [{ name: 'open', app, step: action }],
    checkpoints: [{ name: 'done', app, target: { id: 'done' }, afterAction: 'open' }],
  };
  const agent = await wait((await accepted('agent', { task })).id);
  assert.equal(agent.status, 'succeeded', agent.reason);
  assert.ok(agent.result.rounds[0].modelCalls >= 1);
  assert.deepEqual(agent.result.rounds[0].tokenUsage,
    { reportedCalls: 1, promptTokens: 123, completionTokens: 17, cachedTokens: 42, cacheMissTokens: 81 });
  assert.ok(agent.result.rounds[0].decisions >= 1);
  assert.ok(agent.result.rounds[0].durationMs >= 0);
  assert.deepEqual(agent.result.rounds[0].missing, []);
  const workbench = '/api/runs?view=workbench&deviceId=' + device.id + '&limit=1';
  const first = await get(workbench);
  assert.deepEqual(first.items.map(r => r.id), [agent.id]);
  const second = await get(workbench + '&cursor=' + first.nextCursor);
  assert.deepEqual(second.items.map(r => r.id), [chat.id]);
  assert.equal(second.nextCursor, undefined);
  assert.equal((await request(workbench + '&activeOnly=true&cursor=' + first.nextCursor)).status, 400);
  assert.deepEqual((await get('/api/runs?view=workbench&activeOnly=true')).items, []);
  const eventsUrl = '/api/runs/' + agent.id + '/events';
  const events = await get(eventsUrl);
  assert.ok(events.items.length > 1);
  const stream = await request(eventsUrl, {
    headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(events.items[0].sequence) },
  });
  assert.match(await stream.text(), /event: run.status/);
});

test('HTTP rejects simultaneous writes, cancels queued runs and enforces device scopes', async (t) => {
  const client = await setup(t);
  const { request, accepted, submit, wait, get, blockUntil, actions, device, directory } = client;
  const { promise, resolve } = Promise.withResolvers();
  blockUntil(promise);
  let active, queued;
  try {
    active = await accepted('step', { step: action });
    const signal = AbortSignal.timeout(5000);
    while (!actions.length) await sleep(20, undefined, { signal });
    const rejected = await submit('step', { step: action });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'DEVICE_BUSY');
    queued = await accepted('step', { step: action }, randomUUID(), { onBusy: 'queue', startWithinMs: 3000 });
    assert.equal((await request('/api/runs/' + queued.id + '/cancel', { method: 'POST' })).status, 200);
    assert.equal((await request('/api/runs/' + active.id + '/cancel', { method: 'POST' })).status, 202);
    assert.equal((await get('/api/runs/' + active.id)).status, 'cancelling');
  } finally {
    resolve();
  }
  assert.equal((await wait(active.id)).status, 'cancelled');
  assert.equal((await wait(queued.id)).status, 'cancelled');
  assert.deepEqual(actions, ['tap']);

  const data = new ApiData(join(directory, 'api'));
  const allowed = data.issueToken('viewer', ['devices:read'], [device.id]);
  const reader = data.issueToken('reader', ['runs:read'], [device.id]);
  assert.deepEqual((await (await request('/api/runs?limit=1', { token: reader.token })).json()).items, []);
  const other = data.issueToken('other', ['devices:read'], [randomUUID()]);
  const capturer = data.issueToken('capturer', ['runs:submit'], [device.id]);
  assert.equal((await request('/api/runs', {
    method: 'POST', token: capturer.token, headers: { 'Idempotency-Key': randomUUID() },
    body: { deviceId: device.id, kind: 'capture', input: { reconcilePendingActions: true } },
  })).status, 403);
  assert.equal((await request('/api/devices/' + device.id, { token: allowed.token })).status, 200);
  assert.equal((await request('/api/devices/' + device.id, { token: other.token })).status, 404);
  assert.equal((await request('/api/runs/' + active.id, { token: allowed.token })).status, 403);
  data.revokeToken(allowed.id);
  assert.equal((await request('/api/devices', { token: allowed.token })).status, 401);
  data.close();
});

test('paginated turns retain review status, reason and dialogue with no run or events left', async t => {
  let data;
  t.after(() => data?.close());
  const { directory, get, request, device } = await setup(t);
  data = new ApiData(join(directory, 'api'));
  const grant = { subject: 'local-admin', permissions: ['*'], devices: ['*'] };
  const { summary: { id } } = data.createConversation(grant, device);
  for (let i = 1; i <= 3; i++) {
    const runId = randomUUID();
    const input = { message: 'Question ' + i, conversationId: id, conversationETag: data.getConversation(grant, id).etag };
    const { turn } = data.beginConversation(grant, { kind: 'chat', input }, device, runId);
    data.completeConversation({ id, runId, turn, status: 'failed', reason: 'NO_PROGRESS', answer: 'Stopped' });
  }
  const path = '/api/conversations/' + id + '/turns?limit=2';
  const page = await get(path);
  assert.deepEqual(page.items.map(t => t.turn), [3, 2]);
  assert.equal(page.items[0].status, 'failed');
  assert.equal(page.items[0].reason, 'NO_PROGRESS');
  assert.ok(page.items[0].finishedAt);
  assert.equal(page.items[0].assistant, 'Stopped');
  assert.equal(data.conversationDialogue(grant, id, 4)[2].reason, 'NO_PROGRESS');
  assert.deepEqual((await get(path + '&cursor=' + page.nextCursor)).items.map(t => t.turn), [1]);
  assert.equal((await request('/api/conversations/' + id + '/messages?cursor=' + page.nextCursor)).status, 400);
  const other = data.issueToken('reader', ['conversations:read'], [device.id]);
  assert.equal((await request(path, { token: other.token })).status, 404);
  assert.deepEqual((await (await request('/api/conversations', { token: other.token })).json()).items, []);
});

test('local update checks the desktop principal, exact instance and idle queue before stopping', async t => {
  const { request, get, directory, accepted, wait, blockUntil } = await setup(t, undefined,
    { desktopManaged: true, announceLocalConnection: true });
  const info = await get('/api/capabilities');
  assert.equal(info.desktopManaged, true);
  assert.equal(info.protocolVersion, 1);
  assert.ok(info.buildId);
  const instance = (await request('/healthz')).headers.get('X-OMU-Instance');
  const data = new ApiData(join(directory, 'api'));
  const { token } = data.issueToken('desktop-local', ['*'], ['*']);
  const scoped = data.issueToken('desktop-local', ['*'], [randomUUID()]);
  data.close();
  const stop = (id, key) => request('/api/local/stop-if-idle', {
    method: 'POST', headers: { 'X-OMU-Instance': id }, token: key,
  });
  assert.equal((await stop(instance, secret)).status, 403);
  assert.equal((await stop(instance, scoped.token)).status, 403);
  assert.equal((await stop(randomUUID(), token)).status, 403);
  const gate = Promise.withResolvers();
  blockUntil(gate.promise);
  const run = await accepted('step', { step: action });
  try { assert.equal((await stop(instance, token)).status, 409); }
  finally { gate.resolve(); }
  assert.equal((await wait(run.id)).status, 'succeeded');
  assert.equal((await stop(instance, token)).status, 204);
});

test('old turn rows are migrated once and still readable after service retention', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-turn-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'service.sqlite'));
  db.exec(`
    CREATE TABLE api_turns (conversation_id TEXT, turn INTEGER, run_id TEXT UNIQUE, status TEXT);
    CREATE TABLE service_runs (id TEXT PRIMARY KEY, reason TEXT, finishedAt TEXT);
    INSERT INTO api_turns VALUES ('c',1,'r','legacy_review'),('c',2,'expired','legacy_review');
    INSERT INTO service_runs VALUES ('r','NO_PROGRESS','2026-01-01T00:00:00.000Z');
  `);
  db.close();
  const first = new ApiData(dir);
  first.db.exec('DELETE FROM service_runs');
  first.close();
  const next = new ApiData(dir);
  try {
    const rows = next.db.prepare('SELECT * FROM api_turns ORDER BY turn').all();
    assert.equal(rows[0].reason, 'NO_PROGRESS');
    assert.equal(rows[0].finished_at, '2026-01-01T00:00:00.000Z');
    assert.equal(rows[1].status, 'failed');
    assert.equal(rows[1].reason, null);
  } finally { next.close(); }
});
