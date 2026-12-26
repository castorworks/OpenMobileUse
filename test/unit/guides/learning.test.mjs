import assert from 'node:assert/strict';
import test from 'node:test';
import { learnGuide, maxGuideBytes, parseGuide } from '../../../dist/guides/index.js';
import { guideEvidence, guideRequest } from '../../../dist/guides/evidence.js';
import { modelConfig } from '../../../dist/ai/models/chat.js';

const header = 'name: 微信查找联系人\ndescription: 搜索用户指定的联系人';
const guide = '---\n' + header + '\n---\n# 查找联系人\n在结果中核对姓名，同名时询问用户。';
const profile = { id: 'test', config: modelConfig({ baseURL: 'http://127.0.0.1:12345', model: 'guide-model' }) };
const demo = { goal: '查找微信联系人', recording: { platform: 'android', steps: [{ action: 'tap', label: '搜索' }] } };
const learn = (input, signal = new AbortController().signal) => learnGuide(input, profile, signal);
const invalid = { status: 422, code: 'INVALID_GUIDE' };

test('SKILL.md accepts Chinese display names, folded descriptions, English text and Windows newlines', () => {
  const markdown = '---\nname: Search\ndescription: >-\n  Find a\n  person\nplatforms: [ios, harmony]\n' +
    'keywords:\n  - Contacts\n  - 搜索\n---\n# Search\nCheck the name.\n---\nAvoid partial matches.';
  assert.deepEqual(parseGuide('\uFEFF' + markdown.replaceAll('\n', '\r\n')), {
    name: 'Search', description: 'Find a person', platforms: ['ios', 'harmony'], keywords: ['Contacts', '搜索'], markdown,
  });
  assert.deepEqual(parseGuide(guide), { name: '微信查找联系人', description: '搜索用户指定的联系人',
    platforms: ['android', 'harmony', 'ios'], keywords: [], markdown: guide });
});

test('invalid or excessive frontmatter, aliases, duplicate/conflicting keys and empty guides are rejected', () => {
  for (const extra of ['platforms: []', 'platforms: [android, android]', 'platforms: [windows]', 'platforms: null',
    'keywords: text', 'keywords: [true]', 'keywords: [a, " a "]', 'keywords: [' + '界'.repeat(51) + ']',
    'keywords: [' + Array.from({ length: 17 }, (_, i) => 'k' + i) + ']', 'keywords: [x', 'name: repeated',
    'steps: []', '__proto__: {polluted: yes}', 'constructor: value', '<<: {x: y}', '#'.repeat(4096)]) {
    assert.throws(() => parseGuide('---\n' + header + '\n' + extra + '\n---\nBody'), invalid);
  }
  for (const malformed of ['name: missing', 'name: &a x\ndescription: *a', 'name: !unsafe x\ndescription: x',
    'name: " "\ndescription: x', 'name: [x]\ndescription: y', 'name: ' + 'x'.repeat(101) + '\ndescription: y',
    'name: x\ndescription: ' + 'x'.repeat(501)]) {
    assert.throws(() => parseGuide('---\n' + malformed + '\n---\nBody'), invalid);
  }
  for (const bad of [null, {}, '', '---\n' + header + '\n---\n  ', guide + '\0', guide + '\u202E',
    guide + '界'.repeat(Math.ceil(maxGuideBytes / 3))]) assert.throws(() => parseGuide(bad), invalid);
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

function model(t, content, finish_reason = 'stop', tool_calls = []) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return Response.json({ choices: [{ finish_reason, message: { role: 'assistant', content, tool_calls } }] });
  });
  return requests;
}

test('learning uses a text-only model and sends bounded navigation evidence without recording values or raw labels', async t => {
  const requests = model(t, '```markdown\n' + guide + '\n```');
  const steps = [
    { action: 'launchApp', app: 'com.tencent.mm' },
    { action: 'tap', id: 'private-id', label: '搜索', inApp: 'com.tencent.mm', reading: { value: 'private-old' } },
    { action: 'input', role: 'android.widget.EditText', text: 'private-name', reading: { value: 'private-field' } },
    { action: 'inputFocused', text: 'private-code', window: 'private-window', fieldId: 'private-field' },
    { action: 'verifiedSearch', query: 'private-query', firstResult: 'private-result' },
    { action: 'tapScreenText', text: 'private-contact' },
    { action: 'swipe', fromX: 0.45678, toX: 0.45678, fromY: 0.92345, toY: 0.21234,
      screen: { anchors: [{ label: '通讯录' }, { label: 'private-person' }] } },
    { action: 'tapImage', anchor: 'private-image', label: 'private-prompt', x: 0.6789, y: 0.34567 },
    { action: 'setChecked', label: 'private-person', checked: true, reading: { checked: false, label: 'private-otp' } },
  ];
  const goal = '查找 private-name 13812345678 a@example.com';
  const recording = { platform: 'android', steps };
  const request = guideRequest(goal, recording);
  assert.doesNotMatch(JSON.stringify(request), /private-|13812345678|example\.com|0\.\d{4}|image_url/);
  assert.deepEqual(guideEvidence(request.goal, request.recording), guideEvidence(goal, recording));
  const doc = await learn(request);
  assert.deepEqual(doc.platforms, ['android']);
  assert.deepEqual(parseGuide(doc.markdown), doc);
  assert.equal(requests.length, 1);
  const [{ url, body }] = requests;
  assert.equal(url, 'http://127.0.0.1:12345/chat/completions');
  assert.equal(body.model, 'guide-model');
  assert.ok(!body.tools?.length);
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
  assert.match(body.messages[0].content, /SKILL\.md.+待确认/su);
  assert.doesNotMatch(JSON.stringify(body), /private-|13812345678|example\.com|0\.\d{4}|image_url/);
  const input = JSON.parse(body.messages[1].content);
  assert.equal(input.steps.length, steps.length);
  assert.equal(input.steps[0].app, 'com.tencent.mm');
  assert.equal(input.steps[1].target, '搜索');
  assert.equal(input.steps[2].role, 'EditText');
  assert.equal(input.steps[6].direction, 'up');
  assert.deepEqual(input.steps[6].landmarks, ['通讯录']);
  assert.equal(input.steps[8].checkedBefore, false);
  assert.equal(input.steps[8].checked, true);
});

test('long demonstrations preserve the first and last evidence', async t => {
  const requests = model(t, guide);
  const steps = Array.from({ length: 1000 }, () => ({ inApp: 'com.example.app', action: 'tap' }));
  const result = await learn({ ...demo, language: 'en', recording: { platform: 'ios', steps } });
  assert.deepEqual(result.platforms, ['ios']);
  const { messages } = requests[0].body;
  assert.match(messages[0].content, /English/);
  assert.ok(Buffer.byteLength(JSON.stringify(messages)) <= 16384);
  const input = JSON.parse(messages[1].content);
  assert.equal(input.count, 1000);
  assert.ok(input.steps.length <= 80);
  assert.equal(input.steps[0].index, 1);
  assert.equal(input.steps.at(-1).index, 1000);
});

test('an odd demonstration under a tight budget preserves both ends or fails before invoking', async t => {
  const requests = model(t, guide);
  const input = { goal: 'Show settings', recording: { platform: 'android',
    steps: Array.from({ length: 3 }, () => ({ action: 'tap', inApp: 'com.example.mobile', role: 'Button', label: '搜索' })) } };
  try {
    await learnGuide(input, { ...profile, config: { ...profile.config, contextTokens: 2048 } }, AbortSignal.timeout(3000));
    assert.deepEqual(JSON.parse(requests[0].body.messages.at(-1).content).steps.map(s => s.index), [1, 3]);
  } catch (error) {
    assert.equal(error.code, 'CONTEXT_BUDGET');
    assert.equal(requests.length, 0);
  }
});

test('invalid input and cancellation do not contact a model', async t => {
  const requests = model(t, guide);
  for (const bad of [{ goal: ' ' }, { goal: 'x'.repeat(501) }, { recording: {} },
    { recording: { schemaVersion: 2, platform: 'ios', steps: [{ command: { action: 'tap' } }] } },
    { recording: { platform: 'windows', steps: [{ action: 'tap' }] } },
    { recording: { platform: 'android', steps: [{ action: 'untrusted' }] } },
    { recording: { platform: 'ios', steps: [] } }])
    await assert.rejects(learn({ ...demo, ...bad }), { status: 422, code: 'INVALID_GUIDE_INPUT' });
  await assert.rejects(learn(demo, AbortSignal.abort()), { status: 409, code: 'CANCELLED' });
  assert.equal(requests.length, 0);
});

test('a complete draft survives the chat cutoff and model wrappers while imports stay strict', async t => {
  const body = '核对目标联系人。'.repeat(260) + '核对完成后停止。';
  const draft = '---\n' + header + '\nplatforms: [Android]\n---\n' + body;
  const recording = { platform: 'android', steps: Array.from({ length: 11 },
    (_, i) => i === 5 ? { action: 'input', text: 'private-name' } : { action: 'tap', label: '搜索' }) };
  for (const text of [draft, '以下是草稿。\n\n' + draft, '草稿\r\n```markdown\r\n' + draft + '\r\n```\n请核对。']) {
    assert.throws(() => parseGuide(text), invalid);
    const requests = model(t, text);
    const result = await learn({ goal: 'wx', language: 'zh-CN', recording });
    assert.ok(result.markdown.endsWith(body));
    assert.deepEqual(parseGuide(result.markdown).platforms, ['android']);
    assert.equal(requests.length, 1);
    const { messages, max_tokens } = requests[0].body;
    assert.equal(max_tokens, 4096);
    assert.equal(JSON.parse(messages[1].content).count, 11);
    assert.doesNotMatch(JSON.stringify(messages), /private-name/);
    t.mock.restoreAll();
  }
});

test('document output budget respects a configured small window and reports insufficient space', async t => {
  const requests = model(t, guide);
  const bounded = contextTokens => learnGuide(demo, {
    ...profile, config: { ...profile.config, contextTokens },
  }, new AbortController().signal);
  await bounded(2048);
  const { messages, max_tokens } = requests[0].body;
  assert.equal(max_tokens, 2048 - Math.ceil(Buffer.byteLength(JSON.stringify([messages, []])) / 3));
  await assert.rejects(bounded(1540), { status: 502, code: 'CONTEXT_BUDGET' });
  assert.equal(requests.length, 1);
});

test('invalid, refused and truncated responses report distinct errors without executing or retrying', async t => {
  for (const [code, ...response] of [
    ['GUIDE_INVALID_RESPONSE', guide, 'tool_calls', [{ id: '1', type: 'function',
      function: { name: 'run_skill', arguments: '{}' } }]],
    ['GUIDE_INVALID_RESPONSE', 'bad markdown'],
    ['GUIDE_INVALID_RESPONSE', '```md\n' + guide],
    ['GUIDE_INVALID_RESPONSE', '```md\n' + guide + '\n```\n```md\n' + guide + '\n```'],
    ['GUIDE_INVALID_RESPONSE', 'Here is the draft\n---\n' + header + '\nsteps: []\n---\nBody'],
    ['MODEL_REPLY_TRUNCATED', guide, 'length'],
    ['MODEL_CONTENT_FILTERED', guide, 'content_filter'],
    ['GUIDE_TOO_LARGE', guide + 'x'.repeat(maxGuideBytes)],
  ]) {
    const requests = model(t, ...response);
    await assert.rejects(learn(demo), { status: 502, code, message: code });
    assert.equal(requests.length, 1);
    t.mock.restoreAll();
  }
});

test('model transport failures expose only stable error codes', async t => {
  for (const [code, response] of [
    ['MODEL_HTTP_401', new Response('private detail', { status: 401 })],
    ['MODEL_HTTP_429', new Response('private detail', { status: 429 })],
    ['MODEL_NETWORK_ERROR', undefined],
    ['MODEL_INVALID_JSON', new Response('private detail')],
    ['MODEL_REFUSED', Response.json({ choices: [{ message: { refusal: 'private detail' } }] })],
  ]) {
    const transport = t.mock.method(globalThis, 'fetch', async () => {
      if (!response) throw Error('private detail');
      return response;
    });
    await assert.rejects(learn(demo), { status: 502, code, message: code });
    assert.equal(transport.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});
