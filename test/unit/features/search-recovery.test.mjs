import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';
import { confirmedSearchResult, searchBaseline, searchCropProof, searchResultMarker } from '../../../dist/features/search/verified-search.js';
import { InputEvidence } from '../../../dist/ai/conversation/input-evidence.js';
import { xmlControls } from '../../../dist/perception/layout/native.js';

const query = '城市交通';
const titles = ['地铁换乘指南', '城市交通线路调整'];
function node(role, text, x, y, width, height) {
  return { role, id: 'masked', labels: text ? [text] : [], bounds: { x, y, width, height },
    enabled: true, editable: false, secret: false, clickable: false };
}
const button = { ...node('Button', '搜索', 235, 20, 55, 30), clickable: true };
function page(edit, text = query) {
  const header = edit ? { ...node('EditText', '搜索框', 35, 20, 180, 30), focused: true, editable: true, value: text }
    : node('TextView', text, 35, 20, 180, 30);
  const controls = [header, button];
  if (edit) controls.push(node('TextView', query + '推荐', 20, 100, 150, 35));
  else {
    controls.push(node('RecyclerView', '', 0, 10, 300, 570), node('TextView', '全部', 10, 60, 50, 30));
    for (const [i, title] of titles.entries()) {
      const x = 150 * i;
      controls.push({ ...node('FrameLayout', '', x, 110, 145, 240), clickable: true },
        node('ImageView', '', x, 110, 145, 150), node('TextView', title, x + 5, 265, 130, 50));
    }
  }
  return { app: 'example.search', window: 'main', width: 300, height: 600, rotation: 0, controls };
}

test('a single category and two fresh cards in a full-screen list can verify a static search header', () => {
  const before = page(true, '');
  const confirms = v => confirmedSearchResult(v, searchBaseline(before, before.controls[0]), query);
  assert.equal(confirms(page(false)), true);
  const overlay = page(false);
  overlay.controls.push({ ...node('FrameLayout', '', 150, 360, 145, 160), clickable: true },
    node('ImageView', '', 150, 360, 145, 160), node('TextView', '去登录', 175, 410, 100, 32));
  const found = [];
  searchResultMarker(overlay, searchBaseline(before, before.controls[0]), query, found);
  assert.deepEqual(found, titles);
  assert.equal(confirms(page(false, query + '推荐')), false);
  assert.equal(confirms(page(true)), false);
  const single = page(false);
  single.controls.splice(-3);
  assert.equal(confirms(single), false);
  const suggestions = page(false);
  suggestions.controls.push(node('TextView', '搜索历史', 0, 90, 100, 20));
  assert.equal(confirms(suggestions), false);
  before.controls.push(...page(false).controls.slice(2));
  assert.equal(confirms(page(false)), false);
});

test('whitespace cannot bypass a pending search, ordinary edits retain their exact text', () => {
  for (const search of [true, false]) {
    const before = page(true, '');
    const field = before.controls[0];
    if (!search) { before.controls = [field]; field.labels = ['备注']; }
    const inputs = new InputEvidence();
    for (const text of [query, query + ' ', query + '\r', query + '\n']) {
      if (text !== query) assert.equal(inputs.attempted(before.app, field, text), search);
      inputs.defer({ before, field, selector: { id: field.id, role: field.role }, text });
    }
    assert.equal(inputs.pendingCount, search ? 1 : 4);
  }
});

test('a later write replaces only the pending edit in the same search row', () => {
  const inputs = new InputEvidence();
  const before = page(true, '');
  const field = before.controls[0];
  for (const text of [query, '铁路']) inputs.defer({ before, field, selector: { role: field.role }, text });
  assert.equal(inputs.pendingCount, 1);
  assert.equal(inputs.pendingSearchFor(before.app).text, '铁路');
});

test('OCR proof rejects a changed window, field or native value and never inspects a secret', async () => {
  const png = await sharp({ create: { width: 300, height: 600, channels: 3, background: 'white' } }).png().toBuffer();
  const view = page(true, ''), field = view.controls[0];
  let screenshots = 0;
  const prove = (lines) => searchCropProof({ screenshot: async () => { screenshots++; return png; } },
    view, field, query, AbortSignal.timeout(3000), async () => lines);
  const line = { text: '城 市 交 通', confidence: 0.93 };
  const proof = await prove([line]);
  assert.equal(proof(view, field), true);
  assert.equal(proof({ ...view, window: 'other' }, field), false);
  for (const patch of [{ value: '其他词' }, { id: 'new' }, { showingHint: true }, { focused: false }, { bounds: { ...field.bounds, x: 45 } }]) {
    const changed = { ...field, ...patch };
    assert.equal(proof({ ...view, controls: [changed, button] }, changed), false);
  }
  assert.equal(await prove([line, line]), undefined);
  assert.equal(await prove([{ ...line, confidence: 0.6 }]), undefined);
  field.secret = true;
  assert.equal(await prove([line]), undefined);
  assert.equal(screenshots, 3);
});

test('the placeholder cannot verify a failed search write even when its text matches exactly', async () => {
  for (const [platform, editor] of [
    ['android', '<node package="example.search" class="android.widget.EditText" text="城市交通" hint="城市交通" showing-hint="true" bounds="[35,20][215,50]"'],
    ['ios', '<node type="XCUIElementTypeSearchField" value="城市交通" placeholderValue="城市交通" visible="true" x="35" y="20" width="180" height="30"'],
  ]) {
    const view = page(true, '');
    const [input] = xmlControls(platform, editor + ' focused="true"/>', view.app, 300, 600);
    view.controls[0] = input;
    assert.equal(input.value, '');
    assert.equal(input.showingHint, true);
    let captures = 0;
    const proof = await searchCropProof({ screenshot: async () => { captures++; } }, view, input, query,
      AbortSignal.timeout(2000), async () => [{ text: query, confidence: 0.99 }]);
    assert.equal(proof, undefined);
    assert.equal(captures, 0);
  }
});

async function simulate(t, { compound = false, expire = false, mismatch = false, duplicate = false, wrap = false } = {}) {
  const png = await sharp({ create: { width: 600, height: 1200, channels: 3, background: 'white' } }).png().toBuffer();
  const actions = [], events = [], records = [];
  let view = page(true, ''), scans = 0, attemptedAgain = false;
  const deadlineAt = Date.now() + 120_000;
  const device = {
    snapshot: async () => structuredClone(view),
    screenshot: async () => png,
    async perform(step) {
      actions.push(step.kind);
      if (step.kind === 'input') throw Error('INPUT_NOT_VERIFIED');
      view = page(false);
      if (wrap) t.mock.method(Date, 'now', () => deadlineAt - 20_000);
    },
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const ref = label => obs.controls.find(c => c.label === label)?.ref;
    const reply = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{
      id: obs.observationId, type: 'function', function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] });
    if (!actions.length) return compound ? reply('verified_search', { query }) :
      reply('input_text', { target: obs.controls.find(c => c.editable).ref, text: query });
    if (actions.length === 1 && !scans) return reply('tap', { target: ref('搜索') });
    if (mismatch) return reply('stop_task', { message: '无法确认输入' });
    assert.deepEqual(obs.searchResult, { query, verified: true, visibleItems: 2 });
    if (duplicate && !attemptedAgain) {
      attemptedAgain = true;
      return reply('tap', { target: ref('搜索') });
    }
    if (wrap) {
      assert.match(obs.nextDecision, /Time is short/);
      assert.ok(!tools.some(t => ['tap', 'swipe', 'input_text'].includes(t.function.name)));
    }
    if (expire) t.mock.method(Date, 'now', () => deadline + 1);
    return reply('finish', { evidence: ref(titles[0]), message: titles.join('、') });
  };
  const recognize = async (image, size) => {
    scans++;
    assert.deepEqual(size, { width: 360, height: 60, singleLine: true });
    assert.equal((await sharp(image).metadata()).width, 360);
    return [{ text: mismatch ? query + '推荐' : query, confidence: 0.96, x: 0.5, y: 0.5 }];
  };
  const result = await runConversation(device, 'android:fixture', 'android', [{ user: '搜索城市交通，概述首页' }],
    decide, AbortSignal.timeout(8000), async s => records.push(s.action), (name, code) => events.push(code),
    () => true, undefined, false, undefined, recognize, undefined, undefined, deadlineAt);
  return { result, actions, scans, records, events };
}

for (const compound of [false, true]) test('local search OCR verifies the crop and submits once, compound=' + compound, async t => {
  const { result, actions, scans, records } = await simulate(t, { compound });
  assert.deepEqual(actions, ['input', 'tap']);
  assert.equal(scans, 1);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(records, ['verifiedSearch', 'check']);
});

test('a different OCR value never authorizes submission', async t => {
  const { actions, scans } = await simulate(t, { mismatch: true });
  assert.equal(scans, 1);
  assert.deepEqual(actions, ['input']);
});

test('a deadline during summary returns only verified visible content as a partial result', async t => {
  const { result } = await simulate(t, { expire: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'TIME_BUDGET');
  for (const title of titles) assert.ok(result.answer.includes(title));
});

test('a verified static result header cannot be used to submit the same search again', async t => {
  const { actions, result, events } = await simulate(t, { duplicate: true });
  assert.deepEqual(actions, ['input', 'tap']);
  assert.ok(events.includes('INPUT_ALREADY_ATTEMPTED'));
  assert.equal(result.status, 'succeeded', result.reason);
});

test('the final budget preserves completion tools without offering further interaction', async t => {
  const { actions, result } = await simulate(t, { wrap: true });
  assert.deepEqual(actions, ['input', 'tap']);
  assert.equal(result.status, 'succeeded', result.reason);
});
