import { intentReply } from '../helpers/intent.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import sharp from 'sharp';
import { ApiClient } from '../../dist/api/client.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { GuideLibrary } from '../../dist/storage/guides.js';
import { matchGuide } from '../../dist/guides/match.js';
import { androidWorkbench } from '../helpers/http-workbench.mjs';

const markdown = [
  '---', 'name: Article details', 'description: Open the selected article and verify the detail view.',
  'platforms: [android]', 'keywords: [Tap Article]', '---', '',
  'Use the Details heading as the final evidence. Skip navigation when already there.',
].join('\n');
const message = 'Tap Article and check its title';
const sample = { platform: 'android', steps: [
  { action: 'tap', inApp: 'demo.reader', label: '搜索' },
  { action: 'input', text: 'private words' }, { action: 'tap', x: 0.8123, y: 0.2314 },
] };

async function fixture(t, draftReply) {
  const requests = [], actions = [], payloads = [];
  const original = globalThis.fetch;
  const image = await sharp({ create: { width: 100, height: 200, channels: 3, background: 'white' } }).png().toBuffer();
  const phone = {
    snapshot: async () => ({ app: 'demo.reader', window: 'main', width: 100, height: 200, rotation: 0,
      controls: [{ id: 'heading', labels: [actions.length ? 'Details' : 'Article'], role: 'Text',
        bounds: { x: 10, y: 10, width: 60, height: 20 }, enabled: true, clickable: true, editable: false, secret: false }] }),
    screenshot: async () => image, foregroundApp: async () => 'demo.reader',
    perform: async step => actions.push(step.kind),
    launch: async () => assert.fail('unexpected launch'), back: async () => assert.fail('unexpected back'),
  };
  const transport = (url, options) => {
    if (url.pathname === '/api/guides/learn') payloads.push(JSON.parse(options.body));
    return original(url, options);
  };
  const baseURL = 'https://guide-model.invalid';
  const http = await androidWorkbench(t, phone, transport, [{ id: 'writer', config: { baseURL, model: 'lesson' } }]);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) !== baseURL + '/chat/completions') return original(url, init);
    const body = JSON.parse(init.body);
    const classification = intentReply(body);
    if (classification) return Response.json(classification);
    requests.push(body);
    if (!body.tools && draftReply) return draftReply();
    if (!body.tools) return Response.json({ choices: [{
      finish_reason: 'stop', message: { role: 'assistant', content: markdown },
    }] });
    const obs = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    const args = actions.length ? { completion: 'complete', evidence: obs.controls[0].ref, message: 'Details' } : { target: obs.controls[0].ref };
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
      id: obs.observationId, type: 'function', function: { name: actions.length ? 'finish' : 'tap',
        arguments: JSON.stringify({ observationId: obs.observationId, ...args }) },
    }] } }] });
  });
  async function cli(...args) {
    const entry = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args, '--json'], {
      windowsHide: true, timeout: 15000, env: { ...process.env, OMU_API_URL: http.url, OMU_API_TOKEN: http.token },
    });
    return JSON.parse(stdout);
  }
  return { ...http, requests, actions, payloads, cli };
}

test('a model failure reaches Desktop without provider details and the same demonstration can be retried', async t => {
  const replies = [
    new Response('private provider detail', { status: 401 }),
    Response.json({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: markdown } }] }),
    Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: 'Here is the draft.\n```md\n' + markdown + '\n```' } }] }),
  ];
  const { wb, open, requests, payloads } = await fixture(t, () => replies.shift());
  const source = { goal: message, recording: sample };
  await assert.rejects(wb.learnGuide(source), { code: 'MODEL_HTTP_401', message: 'MODEL_HTTP_401' });
  await assert.rejects(wb.learnGuide(source), { code: 'MODEL_REPLY_TRUNCATED' });
  assert.deepEqual(await wb.learnGuide(source), { markdown });
  assert.equal(requests.length, 3);
  assert.deepEqual(payloads[0], payloads[2]);
  assert.doesNotMatch(JSON.stringify([requests, payloads]), /private words|private provider detail/);
  assert.equal(open.mock.callCount(), 0);
  assert.deepEqual(await wb.listGuides(), []);
});

test('a private demonstration becomes a reviewed draft, then chat reads only the matching guide and acts on the live screen', async t => {
  const { wb, api, id, open, requests, actions, payloads, directory } = await fixture(t);
  const draft = await wb.learnGuide({ goal: message, recording: sample });
  assert.deepEqual(draft, { markdown });
  assert.equal(requests.length, 1);
  assert.equal(payloads[0].modelProfile, 'writer');
  assert.doesNotMatch(JSON.stringify([requests, payloads]), /private words|0\.8123|0\.2314/);
  assert.equal(open.mock.callCount(), 0);
  assert.deepEqual(await wb.listGuides(), []);
  const saved = await wb.saveGuide(draft);
  const guideRef = { id: saved.id, version: 1 };
  assert.equal((await wb.getGuide(guideRef)).markdown, markdown);
  assert.equal(wb.exportGuide(saved), markdown);
  assert.equal((await wb.listGuides())[0].markdown, undefined);
  assert.equal(open.mock.callCount(), 0);
  await wb.saveGuide({ markdown: '---\nname: Music\ndescription: Browse albums\n---\nUnrelated library entry.' });
  await mkdir(join(directory, 'skills'), { recursive: true });
  await writeFile(join(directory, 'skills', 'legacy@1.json'), JSON.stringify({
    schemaVersion: 1, id: 'legacy', version: 1, title: message, platforms: ['android'], steps: [{ action: 'back' }],
  }));
  const runId = await wb.start(id, 'chat', { message });
  await wb.watchers.get(runId)?.done;
  const run = await api.getRun(runId);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.deepEqual(actions, ['tap']);
  assert.equal(requests.length, 3);
  for (const body of requests.slice(1)) {
    const obs = JSON.parse(body.messages.findLast(m => m.role === 'user').content);
    assert.deepEqual(obs.guidance, { name: saved.name, markdown });
    assert.equal(obs.skills, undefined);
    assert.ok(!body.tools.some(tool => tool.function.name === 'run_skill'));
    assert.ok(!JSON.stringify(body.messages).includes('Unrelated library entry'));
    assert.equal(body.messages.filter(m => JSON.stringify(m).includes('Skip navigation')).length, 1);
  }
  assert.deepEqual(run.result.guideRef, { ...guideRef, name: saved.name });
  const history = await wb.conversation(id, run.conversationId);
  assert.deepEqual(history.turns[0].guideRef, run.result.guideRef);
  assert.deepEqual(await wb.learnGuide({ goal: message, conversationId: run.conversationId }), draft);
  assert.deepEqual(payloads.at(-1).recording.steps.map(step => step.action), ['tap', 'check']);
  const changed = await wb.saveGuide({ ...guideRef, markdown: markdown + '\nRevised.' });
  assert.equal(changed.version, 2);
  await assert.rejects(wb.deleteGuide(guideRef), /GUIDE_VERSION_MISMATCH/);
  await assert.rejects(wb.start(id, 'chat', { message, guideRef }), /GUIDE_VERSION_MISMATCH/);
  await wb.deleteGuide(changed);
  await assert.rejects(wb.getGuide(changed), /GUIDE_NOT_FOUND/);
  assert.deepEqual(actions, ['tap']);
});

test('CLI imports reviewed Markdown, pins a specific version in chat and writes a new unsaved SKILL.md', async t => {
  const { cli, directory, id, requests, actions } = await fixture(t);
  const source = join(directory, 'source.md'), output = join(directory, 'SKILL.md');
  await writeFile(source, markdown.replaceAll('\n', '\r\n'));
  const guide = await cli('guides', '--import', source);
  assert.equal(guide.version, 1);
  const report = await cli('chat', '--device', id, '--guide', guide.id + '@1',
    '--message', 'Open the first item and verify the title', '--output', output);
  assert.equal(report.guideFile, output);
  assert.deepEqual(report.guideRef, guide);
  assert.deepEqual(actions, ['tap']);
  assert.ok(requests[0].messages.some(m => JSON.stringify(m).includes('Skip navigation')));
  assert.equal(requests.at(-1).tools, undefined);
  assert.equal(await readFile(output, 'utf8'), markdown);
  assert.equal((await cli('guides')).guides.length, 1);
});

test('guide permissions, accounts, platform and local commands are checked before any device work', async t => {
  const { wb, api, id: deviceId, directory, url, open, requests } = await fixture(t);
  const { id, version } = await wb.saveGuide({ markdown });
  const guideRef = { id, version };
  const db = new ApiData(directory);
  const token = (subject, extra) => db.issueToken(subject, ['runs:submit', 'conversations:write', ...extra], ['*']).token;
  const other = new ApiClient({ baseURL: url, token: token('another', ['guides:read', 'guides:write']) });
  const restricted = new ApiClient({ baseURL: url, token: token('restricted', []) });
  const library = new GuideLibrary(db.db);
  try {
    const owner = { subject: 'local-admin', permissions: ['*'], devices: ['*'] };
    assert.equal(library.forChat(owner, 'android', message)?.markdown, markdown);
    assert.equal(library.forChat(owner, 'ios', message), undefined);
    assert.equal(library.forChat(owner, 'android', 'What is the weather?'), undefined);
    assert.equal(library.forChat({ ...owner, permissions: [] }, 'android', message), undefined);
  } finally { db.close(); }
  const chat = { deviceId, kind: 'chat', input: { message, guideRef } };
  assert.deepEqual((await other.json('/api/guides')).items, []);
  await assert.rejects(other.submitRun(chat), /GUIDE_NOT_FOUND/);
  await assert.rejects(restricted.submitRun(chat), /FORBIDDEN/);
  await assert.rejects(api.submitRun({ ...chat, input: { guideRef, message: 'run demo@1' } }), /UNSUPPORTED_COMMAND/);
  await assert.rejects(api.submitRun({ ...chat, kind: 'script', input: { guideRef } }), /INVALID_REQUEST/);
  await assert.rejects(api.json('/api/guides', { method: 'POST', body: { markdown: '{"steps":[]}' } }), /INVALID_GUIDE/);
  await wb.saveGuide({ ...guideRef, markdown: markdown.replace('[android]', '[ios]') });
  await assert.rejects(api.submitRun({ ...chat, input: { message, guideRef: { id, version: 2 } } }), /GUIDE_PLATFORM_MISMATCH/);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(requests.length, 0);
});

test('guide discovery matches Chinese intents with variable slots and skips ties and incidental words', () => {
  const wechat = { name: '打开微信联系人会话', description: '在微信中进入聊天页面', keywords: ['微信聊天'] };
  assert.equal(matchGuide([wechat], '帮我打开微信里和林沐的聊天'), wechat);
  assert.equal(matchGuide([wechat, { ...wechat }], '微信聊天'), undefined);
  assert.equal(matchGuide([wechat], '打开桌面天气'), undefined);
  assert.equal(matchGuide([wechat], '打开微信支付'), undefined);
  assert.equal(matchGuide([{ name: 'Art', description: 'Painting', keywords: [] }], 'cart'), undefined);
});
