import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { apiDocument, matchOperation } from '../../dist/api/contract.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { createApiServer } from '../../dist/api/server.js';
import { xmlControls } from '../../dist/perception/layout/native.js';
import { platforms, record } from '../helpers/portable-recording.mjs';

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

test('recordings with anonymous input and readback satisfy the public script contract', async () => {
  const validate = ajv.compile({ $ref: schemaId + '#/components/schemas/Script' });
  for (const platform of platforms) {
    const script = JSON.parse(JSON.stringify(await record(platform)));
    assert.ok(validate(script), JSON.stringify({ platform, errors: validate.errors }));
  }
});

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
  let plan;
  const plans = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const { messages, tools } = JSON.parse(raw);
    const message = messages.findLast((entry) => entry.role === 'user' && typeof entry.content === 'string');
    const observation = JSON.parse(message.content);
    let name, args;
    if (observation.observationId === 'plan') {
      plans.push({ messages, tools, observation });
      const selected = typeof plan === 'function' ? plan() : plan;
      [name, args] = selected ? ['ranked_search', selected] : ['other_task', {}];
    } else {
      dialogue = JSON.parse(messages[1].content).dialogue;
      const isTask = tools.some((tool) => tool.function.name === 'act');
      [name, args] = choose?.(observation, tools) ?? (isTask ? ['act', { action: 'open' }] :
        ['finish', { evidence: observation.controls[0]?.ref, message: 'Settings visible.' }]);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock', choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant',
      tool_calls: [{
        id: 'call', type: 'function', function: {
          name, arguments: JSON.stringify({ observationId: observation.observationId, ...args }),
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
    plans,
    set plan(value) { plan = value; },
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
      if (['succeeded', 'failed', 'cancelled', 'needs_review'].includes(run.status)) return run;
      await sleep(20, undefined, { signal });
    }
  };
  return { directory, get, request, device, drivers, submit, accepted, wait, image, actions, afterTap, blockUntil, model };
}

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
  assert.equal(paused.result.modelCalls, 0);
  const { conversationId } = paused;
  async function reply(message) {
    const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
    return wait((await accepted('chat', { message, conversationId, conversationETag })).id);
  }
  // A stale acknowledgement cannot override a fresh lock check or replace the original goal.
  lock = 'swipe';
  const locked = await reply('已解锁');
  assert.equal(locked.reason, 'DEVICE_LOCKED');
  assert.equal(locked.result.modelCalls, 0);
  lock = 'unlocked';
  const seen = [];
  model.choose = obs => {
    seen.push(obs);
    return ['ask_user', { message: '请解锁手机。' }];
  };
  await reply('已解锁');
  assert.equal(model.dialogue.at(-1).user, message);
  assert.ok(seen[0].resumed);
  assert.deepEqual(seen[0].taskProgress.remaining, ['搜索「羊肉粉」']);
  // Model-authored text alone is not a trusted lock signal.
  await reply('已解锁');
  assert.equal(model.dialogue.at(-1).user, '已解锁');
  assert.equal(seen[1].resumed, undefined);
  assert.deepEqual(actions, []);
});

test('continue after manual navigation restores verified goals and reads the new phone state', async t => {
  const { accepted, wait, request, actions, model, afterTap, get } = await setup(t);
  const message = '打开 example.settings，然后只查看夜间模式';
  const seen = [];
  model.choose = (obs, tools) => {
    seen.push({ obs, tools });
    return seen.length === 1 ? ['ask_user', { message: '请打开显示设置' }]
      : ['finish', { evidence: 'foreground', message: '已开启' }];
  };
  const paused = await wait((await accepted('chat', { message })).id);
  assert.equal(paused.status, 'needs_review', paused.reason);
  assert.deepEqual(seen[0].obs.taskProgress.completed, ['打开example.settings']);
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
  assert.match(resumed.result.answer, /夜间模式处于关闭/);
  assert.equal(model.dialogue.at(-1).user, message);
  assert.equal(seen.length, 2);
  assert.ok(seen[1].obs.resumed);
  assert.equal(seen[1].obs.readOnly, true);
  assert.equal(seen[1].tools.some(t => t.function.name === 'tap'), true);
  assert.deepEqual(seen[1].obs.taskProgress.remaining, []);
  assert.deepEqual(actions, ['tap']);
  const recording = await get(path + '/recording');
  assert.deepEqual(recording.steps.map(s => s.action), ['tap', 'check']);
  assert.equal(recording.steps.at(-1).reading.checked, false);
});

test('skills use script permissions and snapshot validated steps before joining a device queue', async t => {
  const { directory, request, get, submit, wait, accepted, device, actions, blockUntil } = await setup(t);
  const folder = join(directory, 'api', 'skills');
  assert.deepEqual((await get('/api/skills')).items, []);
  assert.equal((await submit('script', { skillId: 'omu.app-drawer', skillVersion: 1 })).status, 404);
  await mkdir(folder);
  const input = { skillId: 'demo', skillVersion: 2 };
  const summary = { id: 'demo', version: 2, title: 'Tap Settings', platforms: ['android'] };
  const save = steps => writeFile(join(folder, 'demo@2.json'), JSON.stringify({ schemaVersion: 1, ...summary, steps }));
  await save([action]);
  const older = { ...summary, version: 1 };
  await writeFile(join(folder, 'demo@1.json'), JSON.stringify({ schemaVersion: 1, ...older, steps: [action] }));
  const page = await get('/api/skills?limit=1');
  assert.deepEqual(page.items, [summary]);
  const rest = await get('/api/skills?cursor=' + page.nextCursor);
  assert.deepEqual(rest.items, [older]);
  const data = new ApiData(join(directory, 'api'));
  const { token } = data.issueToken('submit-only', ['runs:submit'], [device.id]);
  data.close();
  assert.equal((await request('/api/skills', { token })).status, 403);
  assert.equal((await request('/api/runs', {
    method: 'POST', token, headers: { 'Idempotency-Key': randomUUID() },
    body: { deviceId: device.id, kind: 'script', input },
  })).status, 403);
  assert.equal((await submit('script', { ...input, skillVersion: 3 })).status, 404);
  for (const invalid of [{ ...input, script: scope }, { skillId: 'demo' }, { skillVersion: 1, script: scope }]) {
    assert.equal((await submit('script', invalid)).status, 400);
  }
  const gate = Promise.withResolvers();
  blockUntil(gate.promise);
  let first, queued;
  try {
    first = await accepted('script', { script: scope });
    queued = await accepted('script', input, randomUUID(), { onBusy: 'queue', startWithinMs: 10000 });
    assert.equal(queued.title, 'demo@2');
    await save([{ action: 'nonexistent' }]);
  } finally {
    gate.resolve();
  }
  assert.equal((await wait(first.id)).status, 'succeeded');
  assert.equal((await wait(queued.id)).status, 'succeeded');
  const invalid = await submit('script', input);
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).code, 'INVALID_SKILL');
  assert.deepEqual(actions, ['tap', 'tap']);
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

test('HTTP returns ordered verified items as JSON for a names-only search', async (t) => {
  const { accepted, wait, afterTap, model } = await setup(t);
  const titles = bookstoreResults(afterTap);
  assert.equal((await wait((await accepted('step', { step: action })).id)).status, 'succeeded');
  const run = await wait((await accepted('chat', {
    message: '搜索书店，列出前两家店铺的名称，返回 JSON 列表', record: false,
  })).id);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.equal(run.result.modelCalls, 1);
  assert.equal(model.plans.length, 1);
  assert.deepEqual(JSON.parse(run.result.answer), titles);
  assert.deepEqual(run.result.items, titles.map(title => ({ title, details: [], reviews: [] })));
});

test('HTTP plans a free-form ranked search once from the current message alone', async t => {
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
  model.plan = { ...collection, format: 'json' };
  const key = randomUUID();
  const first = await accepted('chat', input, key);
  const run = await wait(first.id);
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  assert.equal(run.result.modelCalls, 1);
  assert.equal(run.result.confirmedStepCount, 0);
  assert.equal(run.result.partialItems, undefined);
  assert.deepEqual(run.result.items.map(item => item.title), titles);
  assert.deepEqual(JSON.parse(run.result.answer), titles);
  const replay = await submit('chat', input, key);
  assert.equal(replay.status, 200);
  assert.equal(checkJsonResponse(replay, 'POST', await replay.json()).id, first.id);
  assert.equal((await submit('chat', { ...input, message: message.replace('2', '3') }, key)).status, 409);
  assert.deepEqual(actions, ['tap', 'swipe']);
  assert.equal(model.plans.length, 1);
  const [{ messages, tools, observation }] = model.plans;
  assert.deepEqual(observation, { observationId: 'plan', message });
  assert.deepEqual(tools.map(t => t.function.name).sort(), ['other_task', 'ranked_search']);
  assert.ok(messages.every(m => typeof m.content === 'string'));
  assert.ok(!JSON.stringify(messages).includes(history));
  assert.ok(!JSON.stringify(messages).includes(titles[0]));
});

test('an unlock reply sends the original search request to the planner after preflight', async t => {
  const { accepted, request, wait, afterTap, drivers, model } = await setup(t);
  const query = '书店';
  const message = `在 ${app} 搜索${query}，告诉我前 2 家的店名`;
  model.plan = { app, query, limit: 2, format: 'text' };
  const titles = bookstoreResults(afterTap, query);
  await wait((await accepted('step', { step: action })).id);
  let lock = 'authentication';
  drivers.screen = { getLockState: async () => ({ power: 'awake', lock }) };
  const paused = await wait((await accepted('chat', { message })).id);
  assert.equal(paused.reason, 'DEVICE_AUTH_REQUIRED');
  assert.equal(paused.result.modelCalls, 0);
  assert.deepEqual(model.plans, []);
  const { conversationId } = paused;
  const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
  lock = 'unlocked';
  const last = await wait((await accepted('chat', { message: '已解锁', conversationId, conversationETag })).id);
  assert.equal(last.status, 'succeeded', JSON.stringify(last));
  assert.deepEqual(last.result.items.map(i => i.title), titles);
  assert.equal(last.result.modelCalls, 1);
  assert.deepEqual(model.plans.map(p => p.observation.message), [message]);
});

test('an incomplete ranked search resumes with its verified prefix and saved plan', async t => {
  const { accepted, wait, request, afterTap, model } = await setup(t);
  const titles = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  model.plan = { app, query: '书店', limit: 3, format: 'json' };
  const message = `在 ${app} 搜索书店，按顺序给我前 3 家的名称，返回 JSON 数组`;
  const run = await wait((await accepted('chat', { message }, randomUUID(), { timeoutMs: 2000 })).id);
  assert.equal(run.status, 'needs_review', JSON.stringify(run));
  assert.equal(run.reason, 'TIME_BUDGET');
  assert.ok(run.result.modelCalls > 1);
  assert.equal(run.result.items, undefined);
  assert.deepEqual(run.result.partialItems.map(item => item.title), titles);
  const { conversationId } = run;
  const conversationETag = (await request('/api/conversations/' + conversationId)).headers.get('etag');
  bookstoreResults(afterTap, '书店', [titles[1], '南街书店']);
  const resumed = await wait((await accepted('chat', { message: '继续', conversationId, conversationETag })).id);
  assert.equal(resumed.status, 'succeeded', JSON.stringify(resumed));
  assert.equal(resumed.result.modelCalls, 0);
  assert.deepEqual(resumed.result.items.map(i => i.title), [...titles, '南街书店']);
  assert.deepEqual(JSON.parse(resumed.result.answer), [...titles, '南街书店']);
  assert.equal(model.plans.length, 1);
});

test('the planner can correct invented search terms before any search action is dispatched', async t => {
  const { accepted, wait, model, actions, afterTap } = await setup(t);
  const titles = bookstoreResults(afterTap);
  await wait((await accepted('step', { step: action })).id);
  const beforePlan = [];
  model.plan = () => {
    beforePlan.push(actions.slice());
    return { app, query: beforePlan.length < 3 ? '咖啡店' : '书店', limit: 2, format: 'json' };
  };
  const message = `在 ${app} 搜索书店，列出前 2 家店名，返回 JSON 数组`;
  const run = await wait((await accepted('chat', { message })).id);
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  assert.equal(run.result.modelCalls, 3);
  assert.deepEqual(beforePlan, [['tap'], ['tap'], ['tap']]);
  assert.deepEqual(actions, ['tap', 'swipe']);
  assert.deepEqual(run.result.items.map(item => item.title), titles);
  assert.deepEqual(model.plans.map(p => p.observation.message), [message, message, message]);
  assert.ok(model.plans.every(p => !JSON.stringify(p.messages).includes('咖啡店')));
});

test('HTTP drives the shared device, recording and script services without Desktop', async (t) => {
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

  const recorded = chat.artifacts.find((item) => item.kind === 'recording');
  const create = await request('/api/scripts', { method: 'POST', body: {
    source: 'runRecording', title: 'Settings capture', runId: chat.id, artifactId: recorded.id,
  } });
  assert.equal(create.status, 201, await create.clone().text());
  const scriptId = (await create.json()).id;
  const scriptPath = '/api/scripts/' + scriptId;
  const patch = await request(scriptPath, { method: 'PATCH', body: { title: 'My settings' },
    headers: { 'If-Match': create.headers.get('etag') } });
  assert.equal(patch.status, 200);
  const stale = await request(scriptPath, { method: 'PATCH', body: { title: 'Outdated' },
    headers: { 'If-Match': create.headers.get('etag') } });
  assert.equal(stale.status, 412);
  assert.deepEqual(await get(scriptPath + '/content'), exported);
  const scriptRun = await wait((await accepted('script', { scriptId })).id);
  assert.equal(scriptRun.status, 'succeeded');
  assert.equal(scriptRun.title, 'My settings');
  const scriptPage = await get('/api/scripts?limit=1');
  assert.equal(scriptPage.items[0].id, scriptId);
  const builtins = await get('/api/scripts?cursor=' + scriptPage.nextCursor);
  assert.deepEqual(builtins.items.map(item => item.source), ['builtin', 'builtin']);
  assert.equal((await request('/api/scripts?includeArchived=true&cursor=' + scriptPage.nextCursor)).status, 400);

  const task = {
    schemaVersion: 1, id: 'test.settings', goal: 'Open settings', apps: [app],
    actions: [{ name: 'open', app, step: action }],
    checkpoints: [{ name: 'done', app, target: { id: 'done' }, afterAction: 'open' }],
  };
  const agent = await wait((await accepted('agent', { task })).id);
  assert.equal(agent.status, 'succeeded', agent.reason);
  const scripts = '/api/runs?view=scripts&deviceId=' + device.id + '&limit=1';
  const first = await get(scripts);
  assert.deepEqual(first.items.map(r => r.id), [agent.id]);
  const second = await get(scripts + '&cursor=' + first.nextCursor);
  assert.deepEqual(second.items.map(r => r.id), [scriptRun.id]);
  assert.equal(second.nextCursor, undefined);
  assert.equal((await request(scripts + '&activeOnly=true&cursor=' + first.nextCursor)).status, 400);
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
    active = await accepted('script', { script: scope });
    const signal = AbortSignal.timeout(5000);
    while (!actions.length) await sleep(20, undefined, { signal });
    const rejected = await submit('script', { script: scope });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'DEVICE_BUSY');
    queued = await accepted('script', { script: scope }, randomUUID(), { onBusy: 'queue', startWithinMs: 3000 });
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
    data.completeConversation({ id, runId, turn, status: 'needs_review', reason: 'NO_PROGRESS', answer: 'Stopped' });
  }
  const path = '/api/conversations/' + id + '/turns?limit=2';
  const page = await get(path);
  assert.deepEqual(page.items.map(t => t.turn), [3, 2]);
  assert.equal(page.items[0].status, 'needs_review');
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
  const run = await accepted('script', { script: scope });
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
    INSERT INTO api_turns VALUES ('c',1,'r','needs_review'),('c',2,'expired','failed');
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
