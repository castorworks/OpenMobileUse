import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ApiClient } from '../../dist/api/client.js';
import { createApiServer } from '../../dist/api/server.js';
import { SkillCatalog } from '../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../helpers/skill-fixtures.mjs';
import { ApiData } from '../../dist/storage/api-data.js';

const home = 'example.home';
const settings = 'com.android.settings';
const openSettings = { skillId: 'omu.open-settings', skillVersion: 1 };
const local = {
  schemaVersion: 1, id: 'demo.display', version: 3, title: 'Open display preferences',
  keywords: ['打开设置中的显示选项'], description: '打开系统设置的显示页面',
  platforms: ['android'], steps: [openSettings, { action: 'tap', id: 'display' }],
};

function mockDrivers(phone) {
  return {
    discover: async platform => platform === 'android' ?
      [{ id: 'phone', model: 'Android', platform, connection: 'usb', available: true }] : [],
    status: async platform => ({ platform, available: platform === 'android' }),
    async open(_target, dispatch) {
      phone.sessions++;
      const device = {
        async snapshot() {
          const id = phone.shade ? 'notifications' : phone.app === home ? 'settings' : phone.display ? 'brightness' : 'display';
          return {
            app: phone.app, window: id, width: 100, height: 150, rotation: 0,
            controls: [{
              id, role: 'android.widget.Button', labels: [id], bounds: { x: 10, y: 40, width: 60, height: 20 },
              enabled: true, clickable: true, editable: false, focused: false, secret: false,
            }],
          };
        },
        observe: async () => ({ page: 'other' }),
        screenshot: async () => assert.fail('Unexpected screenshot'),
        back: async () => assert.fail('Unexpected back'),
        move: async () => assert.fail('Unexpected route'),
        foregroundApp: async () => phone.app,
        async launch(step, guard) {
          phone.attempts++;
          if (phone.launchError) throw Error(phone.launchError);
          const app = step.app === 'settings' ? settings : step.app;
          guard?.(app);
          await dispatch('launch', async () => {
            phone.actions.push(app);
            phone.app = app;
          });
          return app;
        },
        perform: (step, _view, node) => dispatch(step.kind, async () => {
          if (['longPress', 'doubleTap', 'drag'].includes(step.kind)) {
            phone.actions.push(step);
            phone.shade = true;
            return;
          }
          if (step.kind === 'swipe') {
            phone.actions.push(step);
            phone.shade = step.from.y === 0 && step.from.x < 0.5 && step.to.y > 0.5;
            return;
          }
          phone.actions.push([step.kind, node.id]);
          phone.display = true;
        }),
        close: async () => {},
      };
      return { device, close: device.close };
    },
    close: async () => {},
  };
}

// A provider may emit a call which was never offered. Deliberately try it
// even for the unprivileged client, then inspect what actually reached the phone.
function mockModel(requests, args) {
  return createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const { messages, tools } = JSON.parse(raw);
    const user = messages.findLast(m => m.role === 'user' && typeof m.content === 'string');
    const observation = JSON.parse(user.content);
    requests.push({ observation, messages, tools });
    const panel = observation.controls.find(c => c.id === 'notifications');
    const [name, parameters] = requests.length === 1 ? ['run_skill', typeof args === 'function' ? await args() : args] :
      panel ? ['finish', { evidence: requests.length === 2 ? 'lastSkill' : panel.ref, message: '通知中心已打开' }] :
      observation.lastSkill?.status === 'succeeded' ?
        ['finish', { evidence: 'foreground', message: '已完成' }] : ['ask_user', { message: '请确认下一步' }];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock', choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', tool_calls: [{
        type: 'function', id: 'call-' + requests.length,
        function: { name, arguments: JSON.stringify({ observationId: observation.observationId, ...parameters }) },
      }],
    } }] }));
  });
}

async function fixture(t, args = openSettings, scriptPermissions = ['scripts:read']) {
  const root = await mkdtemp(join(tmpdir(), 'omu-chat-skills-'));
  const previous = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = root;
  const directory = join(root, 'api');
  const phone = { sessions: 0, attempts: 0, actions: [], app: home };
  const requests = [];
  const model = mockModel(requests, args);
  let service;
  t.after(async () => {
    await service?.close();
    model.close();
    if (previous === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(directory, 'skills'), { recursive: true });
  const localPath = join(directory, 'skills', local.id + '@' + local.version + '.json');
  await writeFile(localPath, JSON.stringify(local));
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const bootstrapToken = randomUUID();
  service = await createApiServer({
    directory, port: 0, bootstrapToken, drivers: mockDrivers(phone),
    skillCatalog: new SkillCatalog(join(directory, 'skills'), skillFixtures),
    profiles: [{ id: 'default', config: { model: 'mock', baseURL: 'http://127.0.0.1:' + model.address().port } }],
  });
  const admin = new ApiClient({ baseURL: service.url, token: bootstrapToken });
  const { items: [device] } = await admin.json('/api/devices');
  const data = new ApiData(directory);
  const permissions = ['runs:submit', 'runs:read', 'conversations:write', 'artifacts:read', ...scriptPermissions];
  const { token } = data.issueToken('chat-user', permissions, [device.id]);
  data.close();
  const api = new ApiClient({ baseURL: service.url, token });
  async function run(kind, input) {
    const { id } = await api.submitRun({ deviceId: device.id, kind, input });
    return api.waitRun(id, { intervalMs: 20, signal: AbortSignal.timeout(10000) });
  }
  async function cli(...args) {
    const entry = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args, '--json'], {
      windowsHide: true, timeout: 15000, env: { ...process.env, OMU_API_URL: service.url, OMU_API_TOKEN: token },
    });
    return JSON.parse(stdout);
  }
  return { api, run, phone, requests, localPath, cli, deviceId: device.id };
}

test('CLI lists phone operations and runs a parameterized switch and wait without model calls', async t => {
  const { cli, phone, requests, deviceId } = await fixture(t);
  const { skills } = await cli('skills');
  for (const id of ['omu.switch-app', 'omu.wait-for-text', 'omu.set-checked', 'omu.swipe-row', 'omu.skip-ad'])
    assert.ok(skills.some(item => item.id === id && item.version === 1), id);
  for (const [skill, args] of [['switch-app', { appName: '设置' }], ['wait-for-text', { label: 'display' }]]) {
    const report = await cli('run', '--device', deviceId, '--skill', 'omu.' + skill + '@1', '--skill-args', JSON.stringify(args));
    assert.equal(report.status, 'succeeded', report.reason);
  }
  assert.deepEqual(phone.actions, [settings]);
  assert.deepEqual(requests, []);
});

function toolOutcome(request) {
  const result = request.messages.findLast(m => m.role === 'tool');
  return JSON.parse(result.content).outcome;
}

test('HTTP chat invokes a bundled skill in its own session, observes the result and records a replayable script', async t => {
  const { api, run, phone, requests } = await fixture(t);
  const chat = await run('chat', { message: '打开设置' });
  const [first, next] = requests;
  assert.ok(first?.observation.skills?.some(skill =>
    skill.id === openSettings.skillId && skill.version === 1 && skill.title), chat.reason);
  const tool = first.tools.find(t => t.function.name === 'run_skill');
  assert.ok(tool);
  assert.ok(['integer', 'number'].includes(tool.function.parameters.properties.skillVersion.type));
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(phone.sessions, 1);
  assert.deepEqual(phone.actions, [settings]);
  assert.equal(first.observation.app, home);
  assert.equal(next.observation.app, settings);
  assert.notEqual(next.observation.observationId, first.observation.observationId);
  assert.partialDeepStrictEqual(next.observation.lastSkill,
    { id: openSettings.skillId, version: 1, status: 'succeeded', steps: 1 });

  const recording = chat.artifacts.find(a => a.kind === 'recording');
  assert.ok(recording);
  const script = await api.json(recording.url);
  assert.equal(script.platform, 'android');
  assert.equal(script.steps.filter(step => step.action === 'launchApp').length, 1);
  phone.app = home;
  const replay = await run('script', { script });
  assert.equal(replay.status, 'succeeded', replay.reason);
  assert.deepEqual(phone.actions, [settings, settings]);
});

test('chat verifies the notification shade from new controls and replays the edge gesture exactly once', async t => {
  const { api, run, phone, requests } = await fixture(t, { skillId: 'omu.notifications', skillVersion: 1 });
  const chat = await run('chat', { message: '打开通知中心' });
  assert.equal(chat.status, 'succeeded', chat.reason);
  const [first, second, third] = requests;
  assert.deepEqual(first.observation.skills.map(s => s.id), ['omu.notifications']);
  assert.equal(second.observation.app, first.observation.app);
  const panel = second.observation.controls.find(c => c.id === 'notifications');
  const finish = second.tools.find(t => t.function.name === 'finish');
  assert.deepEqual(finish.function.parameters.properties.evidence.enum, [panel.ref]);
  assert.equal(toolOutcome(third), 'INVALID_ARGUMENTS');
  assert.equal(phone.actions.length, 1);
  const recording = await api.json(chat.artifacts.find(a => a.kind === 'recording').url);
  assert.deepEqual(recording.steps.map(s => s.action), ['swipe', 'check']);
  phone.shade = false;
  const replay = await run('script', { script: recording });
  assert.equal(replay.status, 'succeeded', replay.reason);
  assert.equal(phone.shade, true);
  assert.deepEqual(phone.actions, [phone.actions[0], phone.actions[0]]);
});

test('HTTP chat, recorded script and direct skill use the same long press', async t => {
  const args = { skillId: 'omu.long-press', skillVersion: 1 };
  const { api, run, requests, phone } = await fixture(t, { ...args, x: 0.4, y: 0.3 });
  const chat = await run('chat', { message: '长按 settings' });
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.deepEqual(requests[0].observation.skills.find(s => s.id === args.skillId).gestureFields, ['x', 'y']);
  const recording = await api.json(chat.artifacts.find(a => a.kind === 'recording').url);
  assert.deepEqual(recording.steps.map(s => s.action), ['longPress', 'check']);
  assert.equal(recording.steps[0].screen.width, 100);
  const calls = requests.length;
  phone.shade = false;
  const replay = await run('script', { script: recording });
  assert.equal(replay.status, 'succeeded', replay.reason);
  phone.shade = false;
  const direct = await run('script', { ...args, skillArgs: { x: '0.4', y: '0.3' } });
  assert.equal(direct.status, 'succeeded', direct.reason);
  assert.equal(requests.length, calls);
  assert.deepEqual(phone.actions, Array(3).fill({ kind: 'longPress', duration: 800, point: { x: 0.4, y: 0.3 } }));
});

test('HTTP chat resolves a local skill at the selected version and runs its nested actions', async t => {
  const { phone, requests, run } = await fixture(t, { skillId: local.id, skillVersion: local.version });
  const chat = await run('chat', { message: '打开设置中的显示选项' });
  const summary = requests[0]?.observation.skills?.find(skill => skill.id === local.id);
  assert.partialDeepStrictEqual(summary,
    { id: local.id, title: local.title, version: local.version, description: local.description });
  for (const field of ['steps', 'fingerprint', 'keywords']) assert.equal(summary[field], undefined);
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(phone.sessions, 1);
  assert.deepEqual(phone.actions, [settings, ['tap', 'display']]);
  assert.partialDeepStrictEqual(requests[1].observation.lastSkill,
    { id: local.id, version: local.version, status: 'succeeded', steps: 2 });
});

test('record:false executes a selected skill once without publishing a recording', async t => {
  const { phone, run } = await fixture(t);
  const chat = await run('chat', { message: '打开设置', record: false });
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.deepEqual(phone.actions, [settings]);
  assert.equal(chat.result.confirmedStepCount, 0);
  assert.ok(!chat.artifacts.some(a => a.kind === 'recording'));
});

test('a skill replaced under the same ID and version during model inference is never executed', async t => {
  const { phone, requests, run, localPath } = await fixture(t, async () => {
    const changed = { ...local, steps: [{ action: 'launchApp', app: 'example.other' }] };
    await writeFile(localPath, JSON.stringify(changed));
    return { skillId: local.id, skillVersion: local.version };
  });
  const chat = await run('chat', { message: '打开设置中的显示选项' });
  assert.ok(requests[0].observation.skills.some(skill => skill.id === local.id && skill.version === local.version));
  assert.equal(chat.status, 'needs_review');
  assert.equal(chat.reason, 'SKILL_CHANGED');
  assert.equal(phone.attempts, 0);
  assert.deepEqual(phone.actions, []);
  assert.ok(!chat.artifacts.some(a => a.kind === 'recording'));
});

test('an explicitly named saved script is the only workflow offered to the chat model', async t => {
  const args = { skillVersion: 1 };
  const { api, phone, requests, run } = await fixture(t, args, ['scripts:read', 'scripts:write']);
  const save = title => api.json('/api/scripts', { method: 'POST', body: {
    title, source: 'document', script: { platform: 'android', steps: [{ action: 'launchApp', app: 'settings' }] },
  } });
  const script = await save('打开设置');
  await save('Private recording');
  args.skillId = 'script:' + script.id;
  const chat = await run('chat', { message: '运行脚本「打开设置」' });
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.deepEqual(requests[0].observation.skills.map(skill => skill.id), [args.skillId]);
  assert.doesNotMatch(JSON.stringify(requests), /Private recording/);
  assert.deepEqual(phone.actions, [settings]);
});

test('chat without scripts:read withholds skill metadata and rejects a fabricated tool call', async t => {
  const { phone, requests, run } = await fixture(t, openSettings, []);
  const chat = await run('chat', { message: '打开设置' });
  assert.ok(requests.length, chat.reason);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /omu\.open-settings|demo\.display|Open display preferences/);
  for (const { observation, tools } of requests) {
    assert.ok(!observation.skills?.length);
    assert.ok(!tools.some(tool => tool.function.name === 'run_skill'));
  }
  assert.equal(toolOutcome(requests[1]), 'TOOL_UNAVAILABLE');
  assert.equal(phone.attempts, 0);
  assert.deepEqual(phone.actions, []);
});

for (const version of ['1', 999]) {
  test('chat rejects an invalid or unavailable skill version ' + JSON.stringify(version) + ' before dispatch', async t => {
    const { phone, requests, run } = await fixture(t, { ...openSettings, skillVersion: version });
    const chat = await run('chat', { message: '打开设置' });
    assert.ok(requests[0]?.tools.some(tool => tool.function.name === 'run_skill'), chat.reason);
    assert.equal(toolOutcome(requests[1]), 'INVALID_ARGUMENTS');
    assert.notEqual(chat.status, 'succeeded');
    assert.equal(phone.attempts, 0);
    assert.deepEqual(phone.actions, []);
    assert.ok(!chat.artifacts.some(a => a.kind === 'recording'));
  });
}

test('a failed skill launch is not repeated or recorded as a confirmed action', async t => {
  const { phone, requests, run } = await fixture(t);
  phone.launchError = 'APP_NOT_INSTALLED';
  const chat = await run('chat', { message: '打开设置' });
  assert.equal(phone.attempts, 1, chat.reason);
  assert.deepEqual(phone.actions, []);
  assert.equal(chat.status, 'needs_review');
  assert.equal(chat.reason, phone.launchError);
  assert.equal(requests.length, 1);
  assert.ok(!chat.artifacts.some(a => a.kind === 'recording'));
});
