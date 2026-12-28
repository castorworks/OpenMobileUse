import test from 'node:test';
import { chatArguments } from '../../helpers/chat-call.mjs';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { runConversation } from '../../helpers/intent.mjs';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { existingResult, CollectionSession } from '../../../dist/ai/conversation/collection-session.js';
import { reviewControls, searchEntry } from '../../../dist/ai/conversation/collection-route.js';
import { conversationTools } from '../../../dist/ai/conversation/tools.js';
import { conversationContext } from '../../../dist/ai/conversation/context.js';
import { validateCall } from '../../../dist/ai/tools/definitions.js';

const task = '搜索枕头，把前两件商品的信息和评论提取出来';
const title = ['云朵枕头', '森林枕头'];
const body = ['枕芯很软，睡觉非常舒服。', '支撑力不错，包装也很好。'];
const finish = ['finish', { evidence: 'foreground', message: '已按画面整理' }];
function text(id, label, y, role = 'Text', x = 10, width = 200) {
  return { id, role, labels: label ? [label] : [], bounds: { x, y, width, height: 32 },
    enabled: true, editable: false, focused: false, secret: false };
}
function mock() {
  const view = { app: 'test.inventory', window: 'list', width: 420, height: 860, rotation: 0, controls: [] };
  function list() {
    view.window = 'list';
    const results = text('results', '', 100, 'List');
    results.bounds.height = 740;
    view.controls = [text('query', '枕头', 10), results];
    for (const [i, label] of title.entries()) {
      const y = 130 + 280 * i;
      const card = { label, ancestor: 'row', bounds: { x: 0, y, width: 380, height: 260 } };
      view.controls.push({ ...text(i ? 'item_title' : 'title', label, y), card }, { ...text('price' + i, '¥' + (100 + i), y + 50), card });
    }
  }
  list();
  let index;
  const actions = [];
  return {
    view, list, actions,
    snapshot: async () => structuredClone(view),
    foregroundApp: async () => view.app,
    async perform(step, current, node) {
      actions.push(step.kind);
      assert.equal(step.kind, 'tap');
      if (node.id.endsWith('title')) {
        index = title.indexOf(node.labels[0]);
        view.window = 'item';
        view.controls = [text('name', title[index], 20), text('tab', '评价(418)', 110)];
      } else if (node.id === 'tab') {
        view.controls = [text('tab', '评价(418)', 30), text('review', body[index], 170)];
      } else assert.fail(node.id);
    },
    async back() { actions.push('back'); list(); },
  };
}
const save = i => ref => ['save_item', { target: ref(title[i]), details: [ref('¥' + (100 + i))] }];
const tap = label => ref => ['tap', { target: ref(label) }];
function timeout() { throw Error('TIME_BUDGET'); }
async function run(device, user, choices, options = {}) {
  const outcomes = [], recorded = [], seen = [];
  let state;
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    if (tools[0].function.name === 'verify_goal') {
      const args = { observationId: obs.observationId, delivery: 'included', state: 'complete', expected: 0,
        ...(obs.evidence.length && { cited: obs.evidence.map(e => e.id) }) };
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'audit',
        function: { name: 'verify_goal', arguments: JSON.stringify(args) } }] };
    }
    const ref = label => [...obs.controls, ...obs.screenText].find(n => (n.label || n.text) === label)?.ref;
    const action = choices[seen.length];
    seen.push(obs);
    assert.ok(action, 'unexpected inference');
    const [name, args] = typeof action === 'function' ? action(ref, obs, tools, deadline) : action;
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: obs.observationId,
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(device, 'test', options.platform ?? 'harmony', [{ user }], decide,
    AbortSignal.timeout(8000), async step => recorded.push(step), (_, status) => outcomes.push(status),
    () => true, options.activity, options.images ?? false, undefined, options.ocr,
    { ...options.vision, ...(options.intent && { intent: options.intent }) },
    { previous: options.previous, save: s => { state = structuredClone(s); } }, options.deadline);
  return { result, recorded, state, outcomes, seen };
}

for (const platform of ['android', 'harmony', 'ios']) {
  test(platform + ' model chooses what to collect and how to answer on an existing result page', async () => {
    const device = mock();
    const answer = '按价格从高到低为森林枕头、云朵枕头。';
    const { result, seen, recorded } = await run(device, '搜索枕头，把前两件商品按价格从高到低排序', [
      save(1), save(0), ref => ['finish', { evidence: ref(title[0]), message: answer }],
    ], { platform });
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(result.answer, answer);
    assert.deepEqual(result.items, [1, 0].map(i => ({ title: title[i], details: ['¥' + (100 + i)], reviews: [] })));
    assert.deepEqual(seen.map(s => s.savedNotes.length), [0, 1, 2]);
    assert.ok(seen.every(s => !s.taskProgress && !s.rankedSearch));
    assert.deepEqual(device.actions, []);
    assert.deepEqual(recorded.map(s => s.reading.label), [title[1], '¥101', title[0], '¥100', title[0]]);
  });
}

test('a review, title and detail can be saved together by current references', async () => {
  const device = mock();
  device.view.controls.push(text('review', body[0], 240));
  const { result, recorded } = await run(device, task, [
    ref => ['save_item', { target: ref(title[0]), details: [ref('¥100')], reviews: [ref(body[0])] }],
    ref => ['finish', { message: '第一条评论为' + body[0], evidence: ref(body[0]) }],
  ]);
  assert.equal(result.answer, '第一条评论为' + body[0]);
  assert.deepEqual(result.items, [{ title: title[0], details: ['¥100'], reviews: [body[0]] }]);
  assert.ok(recorded.some(s => s.reading.label === body[0]));
  assert.deepEqual(device.actions, []);
});

test('review detail navigation and returning to the list require explicit decisions', async () => {
  const device = mock();
  const run1 = await run(device, task, [save(0), tap(title[0]), tap('评价(418)'),
    ref => ['save_finding', { target: ref(body[0]) }], timeout]);
  assert.equal(run1.result.reason, 'TIME_BUDGET');
  assert.equal(run1.result.partialItems.length, 1);
  assert.ok(run1.state.notes.includes(body[0]));
  assert.equal(run1.state.review, false);
  assert.doesNotMatch(JSON.stringify(run1.state), /active_item|observationId|selector/);
  assert.deepEqual(device.actions, ['tap', 'tap']);
  const run2 = await run(device, '继续', [['back', {}], save(1), finish], { previous: run1.state });
  assert.ok(run2.seen[0].savedNotes.includes(body[0]));
  assert.equal(run2.result.status, 'succeeded', run2.result.reason);
  assert.deepEqual(run2.result.items.map(i => i.title), title);
  assert.deepEqual(device.actions, ['tap', 'tap', 'back']);
});

test('a legacy ranked checkpoint restores evidence and never performs its former automatic route', async () => {
  const device = mock();
  const previous = { request: task, collection: { app: device.view.app, query: '枕头', limit: 2, format: 'json' },
    goals: { completed: ['搜索「枕头」'], remaining: ['前两件'], findings: {
      kind: 'items', app: device.view.app, items: [{ title: title[0], details: ['¥100'], reviews: [] }],
    } } };
  const { result, seen } = await run(device, '继续', [finish], { previous });
  assert.equal(result.answer, finish[1].message);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].savedNotes[0], title[0] + ' · ¥100');
  assert.equal(seen[0].rankedSearch, undefined);
  assert.equal(seen[0].taskProgress, undefined);
  assert.deepEqual(device.actions, []);
});

test('a login gate after saving an item prevents further decisions and returns partial evidence', async () => {
  const device = mock();
  const perform = device.perform;
  device.perform = async (...args) => {
    await perform(...args);
    device.view.controls = [text('login', '请先登录', 210), text('button', '登录', 340, 'Button')];
  };
  const { result, seen } = await run(device, task, [save(0), tap(title[0])]);
  assert.equal(result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.equal(result.partialItems[0].title, title[0]);
  assert.equal(seen.length, 2);
  assert.deepEqual(device.actions, ['tap']);
});

test('an exploratory stale tap in a read-only task does not force navigation before a supported answer', async () => {
  const device = mock();
  const { result, seen, outcomes } = await run(device, task, [
    ref => { device.view.window = 'changed'; return tap(title[0])(ref); },
    ref => ['finish', { evidence: ref(title[0]), message: '当前列表可见' + title[0] }],
  ], { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(seen[1].lastBlocker.outcome, 'STALE_OBSERVATION');
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.equal(result.answer, '当前列表可见' + title[0]);
  assert.deepEqual(device.actions, []);
});

function homeSearch() {
  const bar = { ...text('app:id/title_search_bar', '搜索', 66, 'android.widget.RelativeLayout', 10, 400), clickable: false };
  const body = { ...text('', '', 66, 'android.view.View', 52, 275), clickable: true };
  const button = { ...text('', '搜索', 66, 'android.widget.TextView', 337, 70), clickable: true };
  return [bar, body, button];
}

test('separate search entries, a submit covering the center and a second bar remain ambiguous', () => {
  const { view } = mock();
  const [bar, body, button] = homeSearch();
  const entry = (...controls) => searchEntry({ ...view, controls });
  assert.equal(entry(button, body, bar), bar);
  assert.equal(entry({ ...bar, enabled: false }, body, button), undefined);
  assert.equal(entry(bar, body, { ...button, bounds: { ...button.bounds, y: 113 } }), undefined);
  assert.equal(entry(bar, body, { ...button, bounds: { ...button.bounds, x: 172 } }), undefined);
  assert.equal(entry(bar, body, { ...button, id: 'other_search_box' }), undefined);
  assert.equal(entry(bar, body, button, text('search_entry', '搜索栏', 120)), undefined);
  assert.equal(entry(bar, body, button, { ...body, secret: true }), undefined);
});

test('a swipe while a reviews heading is visible does not authorize automatic extraction', () => {
  const session = new CollectionSession();
  const items = title.map(title => ({ title, missing: ['reviews'], details: 1, reviews: 0 }));
  const { view } = mock();
  const detail = { ...view, controls: [text('name', title[0], 30), text('tab', '评价', 80)] };
  session.moved(view, 'tap', title[0], items);
  assert.equal(session.observe(detail, items), title[0]);
  session.moved(detail, 'swipe', undefined, items);
  assert.ok(!session.readingReviews(detail));
});

test('a review needs a dedicated body or independent attribution, never a badge, rating or owner response', () => {
  const { view } = mock();
  view.controls = [text('t', '评价 (313)', 20), text('ad', '这是一段很长的其他内容，不能被当做任何人的评论。', 75),
    text('date', '12月5日', 130), text('badge', '非常好 4.9', 165),
    text('entry', '买回来试了一整晚，睡得非常舒服。', 205), text('time', '昨天', 280),
    text('reply', '商家回复：感谢您的支持，我们一定会做得更好。', 320),
    text('next', '喜欢这个商品的话，记得来看看别的哦。', 370), text('review_text', body[1], 440)];
  assert.deepEqual(reviewControls(view).map(c => c.id), ['entry', 'review_text']);
});

test('a title binding is lost after unrelated navigation, a different item or a new window', () => {
  const session = new CollectionSession();
  const items = title.map(title => ({ title, missing: ['reviews'], details: 1, reviews: 0 }));
  const { view } = mock();
  const item = { ...view, controls: [text('name', title[0], 40), text('tab', 'Reviews', 70)] };
  for (const action of ['back', 'home', 'tap', 'swipe']) {
    session.moved(view, 'tap', title[0], items);
    assert.equal(session.observe(item, items), title[0]);
    session.moved(item, action, 'another link', items);
    assert.equal(session.observe({ ...item, window: 'elsewhere' }, items), undefined);
  }
  session.moved(view, 'tap', title[0], items);
  assert.equal(session.observe(view, items), undefined);
});

test('view all must belong to the review heading, even when a gallery link has the same text', () => {
  const { view } = mock();
  const items = title.map(title => ({ title, missing: ['reviews'], details: 1, reviews: 0 }));
  const gallery = text('all1', '查看全部', 150, 'Text', 300, 70);
  const reviews = text('all2', '查看全部', 450, 'Text', 300, 70);
  const item = { ...view, controls: [text('name', title[0], 25),
    text('photos', '图片', 150), gallery, text('reviews', '评价 (3)', 450), reviews] };
  const reviewView = { ...view, window: 'reviews', controls: [text('query', '搜索评价内容', 25)] };
  for (const link of [gallery, reviews]) {
    const session = new CollectionSession();
    session.moved(view, 'tap', title[0], items);
    assert.equal(session.observe(item, items), title[0]);
    session.moved(item, 'tap', '查看全部', items, link);
    assert.equal(session.observe(reviewView, items), link === reviews ? title[0] : undefined);
  }
});

test('a review-only page can be identified by adjacent filters after a verified tap', () => {
  const { view } = mock();
  const items = title.map(title => ({ title, missing: ['reviews'], details: 1, reviews: 0 }));
  const item = { ...view, controls: [text('name', title[0], 25), text('tab', '评价 (38)', 120)] };
  for (const y of [25, 180]) {
    const session = new CollectionSession();
    session.moved(view, 'tap', title[0], items);
    assert.equal(session.observe(item, items), title[0]);
    session.moved(item, 'tap', '评价 (38)', items);
    const page = { ...view, window: 'reviews', controls: [
      text('neutral', '中评0', 25, 'Text', 10, 70), text('negative', '差评0', y, 'Text', 150, 70),
    ] };
    assert.equal(session.observe(page, items), y === 25 ? title[0] : undefined);
    session.moved(page, 'back', undefined, items);
    assert.equal(session.observe(view, items), undefined);
  }
});

test('prefilled queries, history and obscured recycled labels are not collection evidence', () => {
  const { view } = mock();
  assert.ok(existingResult(view, '枕头'));
  const field = { ...view.controls[0], editable: true, value: '枕头' };
  const typed = { ...view, controls: [field, ...view.controls.slice(1)] };
  assert.equal(existingResult(typed, '枕头'), undefined);
  assert.equal(existingResult({ ...view, controls: [...view.controls, text('history', '搜索历史', 110)] }, '枕头'), undefined);
  const overlay = { ...text('bar', '', 48, 'Stack'), clickable: true };
  const hidden = { ...text('old', title[1], 48), clickable: false };
  const controls = [...view.controls, hidden, overlay, text('filter', '筛选', 48)];
  const all = screenControls({ ...view, controls }, undefined, undefined, task, true).controls;
  assert.equal(all.filter(c => c.label === title[1]).length, 1);
  assert.ok(all.some(c => c.label === '筛选'));
});

test('trimmed contexts and tool validation restrict every detail and review ref', () => {
  const { view } = mock();
  for (let i = 0; i < 125; i++) view.controls.push(text('field' + i, 'item ' + i, i + 120));
  const native = screenControls(view, undefined, undefined, task, true);
  const tools = conversationTools('t1', 'android', native, { screenText: new Map() },
    { capabilities: {} });
  const prompt = conversationContext({ controls: native.controls, screenText: [], observationId: 't1' },
    { dialogue: [{ user: task }], savedNotes: [] }, tools, [], 14000);
  const fields = prompt.tools.find(t => t.function.name === 'save_item').function.parameters.properties;
  const visible = prompt.screen.controls.filter(c => c.label).map(c => c.ref);
  assert.ok(visible.length < native.controls.length);
  assert.deepEqual(fields.details.items.enum, visible);
  assert.deepEqual(fields.reviews.items.enum, visible);
  assert.ok(!fields.target.enum.includes('active_item'));
  for (const details of [['n999'], [visible[0], visible[0]], [42], 'n1', visible.slice(0, 9)]) {
    assert.equal(validateCall(prompt.tools, 'save_item', JSON.stringify({
      observationId: 't1', target: visible[0], details,
    })), 'INVALID_ARGUMENTS');
  }
});

test('OCR-only evidence is re-read before saving and uses existing replay actions', async () => {
  const device = mock();
  device.view.controls = [];
  const png = await sharp({ create: { width: 420, height: 860, channels: 3, background: 'white' } }).png().toBuffer();
  device.screenshot = async () => png;
  let calls = 0;
  const ocr = async () => {
    calls++;
    return title.map((text, i) => ({ text, x: 0.4, y: 0.2 + i * 0.4, confidence: 0.98 }));
  };
  const saveTitle = i => ref => ['save_item', { target: ref(title[i]) }];
  const { result, recorded } = await run(device, '列出前两件商品的名称', [saveTitle(0), saveTitle(1), finish], { ocr });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.ok(calls >= 4);
  assert.deepEqual(result.evidence.map(e => e.fields[0].source), ['ocr', 'ocr']);
  assert.deepEqual(recorded.filter(r => r.action === 'checkScreenText').map(r => r.text), title);
});

test('a changing OCR price rejects the entire item without retaining a partial title', async () => {
  const device = mock();
  device.view.controls = [];
  const png = await sharp({ create: { width: 420, height: 860, channels: 3, background: 'white' } }).png().toBuffer();
  device.screenshot = async () => png;
  let reads = 0;
  const ocr = async () => [title[0], ++reads > 1 ? '¥101' : '¥100'].map((text, i) => ({
    text, x: 0.3, y: 0.1 + i * 0.2, confidence: 0.98,
  }));
  const { result, outcomes, recorded } = await run(device, '提取前两件商品的价格', [save(0), timeout], { ocr });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.deepEqual(recorded, []);
  assert.equal(result.partialItems, undefined);
  assert.equal(result.evidence, undefined);
});
