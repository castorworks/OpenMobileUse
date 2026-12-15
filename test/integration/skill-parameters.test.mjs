import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { createApiServer } from '../../dist/api/server.js';
import { discoverChatSkills, resolveChatSkill } from '../../dist/api/chat-skills.js';
import { skillSummary } from '../../dist/ai/conversation/skills.js';
import { SkillCatalog } from '../../dist/automation/workflows/catalog.js';
import { parseSkillInvocation } from '../../dist/automation/workflows/discovery.js';
import { compileScript } from '../../dist/automation/runner.js';

const sample = JSON.parse(await readFile(new URL('../../examples/skill-templates/demo.search@1.json', import.meta.url)));
const grant = { permissions: ['scripts:read'] };
const input = { action: 'input', id: 'query', text: { param: 'query' }, replace: true };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'omu-params-'));
  const directory = join(root, 'skills');
  await mkdir(directory);
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async changes => {
    const skill = { ...sample, ...changes };
    await writeFile(join(directory, skill.id + '@' + skill.version + '.json'), JSON.stringify(skill));
  };
  return { root, write, catalog: new SkillCatalog(directory) };
}

test('explicit skill arguments stay literal, private and limited to the selected revision', async t => {
  const { catalog, write } = await fixture(t);
  await write({});
  const args = { query: '猫咪 "quoted" script:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa other@1' };
  const command = '运行 demo.search@1 ' + JSON.stringify(args);
  const parsed = { id: sample.id, version: 1, skillArgs: args };
  assert.deepEqual(parseSkillInvocation(command), parsed);
  assert.deepEqual(parseSkillInvocation(command.replace('运行', 'Run')), parsed);
  assert.equal(parseSkillInvocation('Do not run demo.search@1'), undefined);
  for (const arg of ['{}', '[]', '{', 'null', '1', '"text"', '{"query":1}', '{"query": "a"} run demo.x@1', '{"prototype":"x"}'])
    assert.throws(() => parseSkillInvocation('run demo.search@1 ' + arg), /INVALID_SKILL_ARGUMENTS/);
  const data = { namedScripts: assert.fail };
  for (const platform of sample.platforms) {
    for (const term of [sample.title, sample.id, sample.id + '@1', '运行 demo.search@2 {"query":"no"}'])
      assert.deepEqual(await catalog.discover(platform, term), []);
    assert.deepEqual(await discoverChatSkills(data, { permissions: [] }, catalog, platform, command), []);
    const [candidate] = await discoverChatSkills(data, grant, catalog, platform, command);
    assert.deepEqual(candidate.skillArgs, args);
    assert.deepEqual(skillSummary(candidate), {
      id: sample.id, version: 1, title: sample.title, description: sample.description,
    });
    const bound = await resolveChatSkill(data, grant, catalog, platform, candidate);
    assert.deepEqual(bound.steps, [{ action: 'verifiedSearch', query: args.query, firstResult: false }]);
    assert.equal((await compileScript(bound, platform)).steps.length, 1);
    await assert.rejects(resolveChatSkill(data, { permissions: [] }, catalog, platform, candidate), /FORBIDDEN/);
  }
  const [selected] = await catalog.discover('ios', command);
  await write({ steps: [input] });
  await assert.rejects(resolveChatSkill(data, grant, catalog, 'ios', selected), /SKILL_CHANGED/);
});

test('parameter declarations reject unused branches, dynamic targets and malformed or missing arguments', async t => {
  const { catalog, write } = await fixture(t);
  const resolve = args => catalog.resolve(sample.id, 1, 'android', undefined, args);
  for (const change of [
    { parameters: {} }, { parameters: { query: { type: 'string', maxLength: 201 } } },
    { parameters: { query: { type: 'number', maxLength: 5 } } },
    { parameters: { query: { type: 'string', maxLength: 5, default: 'text' } } },
    { steps: [{ ...input, platforms: ['android'] }] }, { steps: [{ ...input, text: { param: 'miss' } }] },
    { steps: [{ ...input, text: { param: 'query', command: 'extra' } }] },
    { steps: [input, { action: 'tap', label: { param: 'query' } }] },
    { steps: [input, { action: 'launchApp', app: { param: 'query' } }] },
    { steps: [input, { action: 'tap', id: 'x', inApp: { param: 'query' } }] },
    { steps: [input, { skillId: 'demo.other', skillVersion: 1, skillArgs: { query: 'fixed' } }] },
  ]) {
    await write(change);
    await assert.rejects(resolve({ query: 'x' }), /INVALID_SKILL$/);
  }
  await write({ steps: [input] });
  for (const args of [undefined, null, {}, { bad: 'x' }, { query: 2 }, { query: '' }, { query: ' ' },
    { query: 'a\nb' }, { query: 'x'.repeat(81) }, { query: 'ok', text: 'other' }])
    await assert.rejects(resolve(args), /INVALID_SKILL_ARGUMENTS/);
  await assert.rejects(catalog.discover('ios', 'run demo.search@1'), /INVALID_SKILL_ARGUMENTS/);
  await write({ id: 'demo.child', steps: [input] });
  await write({ steps: [input, { skillId: 'demo.child', skillVersion: 1 }] });
  await assert.rejects(resolve({ query: 'no implicit forwarding' }), /INVALID_SKILL_ARGUMENTS/);
  await write({ parameters: undefined, steps: [{ action: 'goHome' }] });
  await assert.rejects(resolve({ query: 'unexpected' }), /INVALID_SKILL_ARGUMENTS/);
  assert.deepEqual((await resolve()).steps, [{ action: 'goHome' }]);
});

test('HTTP binds explicit chat and script arguments before execution, then replays literal recordings without a model', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omu-params-http-'));
  const previous = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = root;
  const writes = [];
  const noop = async () => {};
  const drivers = {
    discover: async platform => platform === 'android'
      ? [{ id: 'mock', platform, model: 'Fixture', available: true, connection: 'usb' }] : [],
    status: async platform => ({ platform, available: platform === 'android' }),
    open: async (_target, dispatch) => ({
      device: {
        snapshot: async () => ({
          app: 'demo.app', window: 'search', width: 200, height: 400, rotation: 0,
          controls: [{
            id: 'query', labels: ['Search'], role: 'EditText', enabled: true, editable: true,
            secret: false, focused: true, value: writes.at(-1) ?? '', bounds: { x: 10, y: 30, width: 100, height: 25 },
          }],
        }),
        perform: async step => dispatch(step.kind, async () => { writes.push(step.text); }),
        close: noop, launch: noop, back: noop, observe: noop, move: noop, foregroundApp: noop, screenshot: assert.fail,
      }, close: noop,
    }),
    close: noop,
  };
  const token = randomUUID();
  let service;
  t.after(async () => {
    await service?.close();
    if (previous === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  service = await createApiServer({ directory: join(root, 'api'), port: 0, bootstrapToken: token, drivers, profiles: [] });
  await mkdir(join(root, 'api', 'skills'), { recursive: true });
  await writeFile(join(root, 'api', 'skills', 'demo.search@1.json'), JSON.stringify({ ...sample, steps: [input] }));
  const api = new ApiClient({ baseURL: service.url, token });
  const { items: [{ id: deviceId }] } = await api.json('/api/devices');
  const { items } = await api.json('/api/skills');
  assert.deepEqual(items.find(item => item.id === sample.id).parameters, sample.parameters);
  const run = async (kind, input) => {
    const { id } = await api.submitRun({ kind, deviceId, input });
    return api.waitRun(id, { intervalMs: 10, signal: AbortSignal.timeout(5000) });
  };
  const ref = { skillId: sample.id, skillVersion: 1 };
  await assert.rejects(run('script', ref), { code: 'INVALID_SKILL_ARGUMENTS' });
  await assert.rejects(run('script', { ...ref, skillArgs: { bad: 'x' } }), { code: 'INVALID_SKILL_ARGUMENTS' });
  await assert.rejects(run('script', { ...ref, skillArgs: { query: 1 } }), { code: 'INVALID_REQUEST' });
  await assert.rejects(run('script', { script: { steps: [{ action: 'goHome' }] }, skillArgs: { query: 'x' } }),
    { code: 'INVALID_REQUEST' });
  assert.deepEqual(writes, []);
  const manual = await run('script', { ...ref, skillArgs: { query: 'first' } });
  assert.equal(manual.status, 'succeeded', manual.reason);
  const chat = await run('chat', { message: '运行 demo.search@1 {"query":"小猫"}' });
  assert.equal(chat.status, 'succeeded', chat.reason);
  assert.equal(chat.result.modelCalls, 0);
  const recording = await api.json(chat.artifacts.find(item => item.kind === 'recording').url);
  assert.deepEqual(recording.steps, [{ ...input, text: '小猫' }]);
  const replay = await run('script', { script: recording });
  assert.equal(replay.status, 'succeeded', replay.reason);
  assert.deepEqual(writes, ['first', '小猫', '小猫']);
});
