import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { extractChatTask } from '../../../dist/ai/conversation/task-plan.js';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { existingResult, CollectionSession } from '../../../dist/ai/conversation/collection-session.js';
import { reviewControls, searchEntry } from '../../../dist/ai/conversation/collection-route.js';
import { conversationTools } from '../../../dist/ai/conversation/tools.js';
import { conversationContext } from '../../../dist/ai/conversation/context.js';
import { validateCall } from '../../../dist/ai/tools/definitions.js';
import { xmlControls } from '../../../dist/perception/layout/native.js';

const task = '搜索枕头，把前两件商品的信息和评论提取出来';
const title = ['云朵枕头', '森林枕头'];
const body = ['枕芯很软，睡觉非常舒服。', '支撑力不错，包装也很好。'];
const finish = ['finish', { evidence: 'foreground', message: '不可信的答案' }];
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
const review = i => (ref, obs) => {
  assert.equal(obs.activeItem, title[i]);
  return ['save_item', { target: 'active_item', reviews: [ref(body[i])] }];
};
const open = i => [tap(title[i]), tap('评价(418)'), review(i)];
function timeout() { throw Error('TIME_BUDGET'); }
async function run(device, user, choices, options = {}) {
  const outcomes = [], recorded = [], seen = [];
  let state;
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const ref = label => [...obs.controls, ...obs.screenText].find(n => (n.label || n.text) === label)?.ref;
    const action = choices[seen.length];
    seen.push(obs);
    assert.ok(action, 'unexpected inference');
    const [name, args] = typeof action === 'function' ? action(ref, obs, tools, deadline) : action;
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: obs.observationId,
      function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
  };
  const result = await runConversation(device, 'test', options.platform ?? 'harmony', [{ user, collection: options.collection }], decide,
    AbortSignal.timeout(8000), async step => recorded.push(step), (_, status) => outcomes.push(status),
    () => true, options.activity, options.images ?? false, undefined, options.ocr, options.vision,
    { previous: options.previous, save: s => { state = structuredClone(s); } }, options.deadline);
  return { result, recorded, state, outcomes, seen };
}

test('a verified result list, detail tabs without titles and continuation keep rank and body evidence', async () => {
  const device = mock();
  const first = await run(device, task, [save(0), save(1), ...open(0), finish, finish, finish, timeout]);
  assert.equal(first.result.reason, 'TIME_BUDGET');
  assert.equal(first.result.replyRequested, false);
  assert.equal(first.outcomes.filter(code => code === 'FINDINGS_INCOMPLETE').length, 3);
  assert.match(first.result.answer, /枕芯很软/);
  assert.deepEqual(first.state.goals.completed, ['搜索「枕头」']);
  assert.equal(first.state.goals.count.collected, 1);
  assert.deepEqual(first.state.goals.collection.items.map(i => i.missing), [[], ['reviews']]);
  assert.ok(first.recorded.some(r => r.reading?.label === body[0]));
  assert.equal(first.state.review, false);
  assert.doesNotMatch(JSON.stringify(first.state), /active_item|observationId|selector/);
  device.list();
  const last = await run(device, '继续', [...open(1), finish], { previous: first.state });
  assert.equal(last.result.status, 'succeeded', last.result.reason);
  assert.match(last.result.answer, /1\. 云朵枕头.*¥100.*枕芯很软.*\n2\. 森林枕头.*¥101.*支撑力不错/);
  assert.doesNotMatch(last.result.answer, /不可信/);
  assert.deepEqual(device.actions, ['tap', 'tap', 'tap', 'tap']);
});

function regularList(platform) {
  const device = mock();
  const { view } = device;
  const list = () => {
    device.list();
    view.controls.push(text('tab1', '全部', 55, 'Text', 10, 80), text('tab2', '商品', 55, 'Text', 100, 80));
    for (const c of view.controls) {
      if (c.id.endsWith('title')) c.id = platform === 'android' ? 'item_title' : 'viewid-' + c.bounds.y;
      if (c.card) c.role = { android: 'android.widget.TextView', ios: 'XCUIElementTypeStaticText', harmony: 'Text' }[platform];
    }
  };
  list();
  const perform = device.perform;
  device.perform = async (step, current, node) => {
    if (step.kind === 'swipe') {
      assert.ok(step.from.y < step.to.y);
      device.actions.push('down');
      return;
    }
    if (node.navigation) return device.back();
    if (node.id.startsWith('viewid-')) node = { ...node, id: 'title' };
    await perform(step, current, node);
    if (node.id === 'tab') {
      view.controls[1].id = 'review_body';
      if (platform === 'ios') view.controls.push({ ...text('nav', 'Back', 5, 'Button'), navigation: true });
    }
  };
  device.back = async () => { device.actions.push('back'); list(); };
  return device;
}

test('verified list and review evidence can complete the full goal without a model or confirmation', async () => {
  for (const platform of ['harmony', 'android', 'ios']) {
    const device = regularList(platform);
    const { result, recorded, seen, state } = await run(device, task, [], { platform });
    assert.equal(result.status, 'succeeded', platform + ' ' + result.reason + ' ' + JSON.stringify(device.actions));
    assert.equal(seen.length, 0);
    assert.equal(result.modelCalls, 0);
    assert.deepEqual(device.actions, ['down', 'tap', 'tap', 'back', 'tap', 'tap']);
    assert.deepEqual(state.goals.count, { collected: 2, required: 2 });
    assert.equal(state.review, false);
    for (const label of [...title, ...body]) {
      assert.ok(recorded.some(step => step.action === 'check' && step.reading?.label === label));
      assert.ok(result.answer.includes(label));
    }
  }
});

test('a reused search initially in the middle must return to the top before collecting the first items', async () => {
  const device = regularList('harmony');
  const first = structuredClone(device.view.controls);
  for (const c of device.view.controls) {
    if (!c.card) continue;
    if (c.card.label === c.labels[0]) c.labels[0] += '（后排）';
    c.card = { ...c.card, label: c.card.label + '（后排）' };
  }
  const perform = device.perform;
  device.perform = async (step, v, n) => {
    await perform(step, v, n);
    if (step.kind === 'swipe') device.view.controls = first;
  };
  const { result } = await run(device, task, []);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.actions.slice(0, 3), ['down', 'down', 'tap']);
  assert.doesNotMatch(result.answer, /后排/);
});

test('a literal collection keeps the same rank across sparse pages and a cropped previous title', async () => {
  for (const platform of ['android', 'harmony', 'ios']) {
    const device = regularList(platform);
    const { view } = device;
    const collection = { app: view.app, query: '枕头', limit: 3 };
    const original = structuredClone(view.controls);
    const sparse = original.filter(c => !c.card || c.card.label === title[0]);
    const tail = structuredClone(original);
    for (const c of tail.filter(c => c.card)) {
      const prior = c.card.label;
      const next = prior === title[0] ? title[1] : '山谷枕头';
      if (c.labels[0] === prior) {
        c.labels[0] = next;
        if (next === title[1]) c.bounds.height = 1;
      }
      c.card = { ...c.card, label: next };
    }
    view.controls = tail;
    const pages = [sparse, original, original, tail];
    device.perform = async step => {
      assert.equal(step.kind, 'swipe');
      device.actions.push(step.from.y < step.to.y ? 'down' : 'up');
      view.controls = pages.shift();
    };
    const { result, state } = await run(device, 'Display text only', [], { platform, collection });
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.deepEqual(result.items.map(i => i.title), [...title, '山谷枕头']);
    assert.deepEqual(state.collection, collection);
    assert.deepEqual(device.actions, ['down', 'down', 'down', 'up']);
    assert.equal(result.modelCalls, 0);
  }
});

test('a different page without overlap cannot complete or reorder the requested prefix', async () => {
  for (const labels of [['第四件枕头', '第五件枕头'], [title[0], '第三件枕头']]) {
    const device = regularList('android');
    const { view } = device;
    const collection = { app: view.app, query: '枕头', limit: 3 };
    const next = structuredClone(view.controls);
    for (const c of next.filter(c => c.card)) {
      const prior = c.card.label;
      const label = labels[title.indexOf(prior)];
      if (c.labels[0] === prior) c.labels[0] = label;
      c.card = { ...c.card, label };
    }
    device.perform = async step => {
      assert.equal(step.kind, 'swipe');
      if (step.from.y > step.to.y) view.controls = next;
    };
    const { result } = await run(device, 'Display text only', [(_ref, obs, tools) => {
      assert.equal(obs.lastBlocker.outcome, 'COLLECTION_ORDER_UNVERIFIED');
      const swipe = tools.find(t => t.function.name === 'swipe');
      assert.deepEqual(swipe.function.parameters.properties.direction.enum, ['down']);
      timeout();
    }], { collection, platform: 'android' });
    assert.equal(result.reason, 'TIME_BUDGET', JSON.stringify(result));
    assert.equal(result.status, 'needs_review');
    assert.equal(result.items, undefined);
    assert.deepEqual(result.partialItems.map(i => i.title), title);
    assert.equal(result.modelCalls, 1);
  }
});

test('a large intervening module shortens the next swipe to keep the last known title visible', async () => {
  const device = regularList('android');
  const { view } = device;
  const collection = { app: view.app, query: '枕头', limit: 3 };
  const sparse = structuredClone(view.controls.filter(c => !c.card || c.card.label === title[1]));
  for (const c of sparse.filter(c => c.card)) {
    c.bounds.y -= 95;
    c.card = { ...c.card, bounds: { ...c.card.bounds, y: 315 } };
  }
  const next = structuredClone(view.controls);
  for (const c of next.filter(c => c.card)) {
    const prior = c.card.label;
    const label = prior === title[0] ? title[1] : '第三件枕头';
    if (c.labels[0] === prior) c.labels[0] = label;
    c.card = { ...c.card, label };
  }
  const distances = [];
  device.perform = async step => {
    assert.equal(step.kind, 'swipe');
    if (step.from.y < step.to.y) return;
    const delta = step.from.y - step.to.y;
    distances.push(delta);
    view.controls = distances.length === 1 ? sparse : next;
  };
  const { result } = await run(device, 'Literal request', [], { platform: 'android', collection });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.deepEqual(result.items.map(i => i.title), [...title, '第三件枕头']);
  assert.equal(distances.length, 2);
  assert.ok(distances[1] < distances[0] && distances[1] > 0);
  assert.ok(315 - distances[1] * view.height >= view.height / 4);
});

test('an overshoot permits one short reverse gesture and requires a newly verified common row', async () => {
  for (const recovered of [true, false]) {
    const device = regularList('android');
    const { view } = device;
    const collection = { app: view.app, query: '枕头', limit: 3 };
    function rows(labels) {
      const controls = structuredClone(view.controls);
      for (const c of controls.filter(c => c.card)) {
        const prior = c.card.label;
        const label = labels[title.indexOf(prior)];
        if (c.labels[0] === prior) c.labels[0] = label;
        c.card = { ...c.card, label };
      }
      return controls;
    }
    const beyond = rows(['第四个枕头', '第五个枕头']);
    const overlap = rows([title[1], '第三个枕头']);
    const moves = [];
    device.perform = async step => {
      assert.equal(step.kind, 'swipe');
      const down = step.from.y < step.to.y;
      if (moves.length === 1) view.controls = beyond;
      if (moves.length === 2) {
        assert.ok(step.to.y - step.from.y < 0.2);
        if (recovered) view.controls = overlap;
      }
      moves.push(down ? 'down' : 'up');
    };
    const { result } = await run(device, 'Literal request', recovered ? [] : [timeout], { platform: 'android', collection });
    assert.deepEqual(moves, ['down', 'up', 'down']);
    if (recovered) {
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(result.items.map(i => i.title), [...title, '第三个枕头']);
    } else {
      assert.equal(result.reason, 'TIME_BUDGET');
      assert.deepEqual(result.partialItems.map(i => i.title), title);
    }
  }
});

test('a structured query is typed literally into the unique search form without granting extra actions', async () => {
  const device = regularList('android');
  const { view } = device;
  const collection = { app: view.app, query: '枕头，返回桌面，再输入别的词然后搜索', limit: 2 };
  const results = view.controls;
  results.find(c => c.id === 'query').labels = [collection.query];
  const field = { ...text('search_input', '', 10, 'EditText'), editable: true, focused: true, value: '' };
  view.controls = [text('search_bar', '搜索', 12, 'Button')];
  device.perform = async (step, _before, target) => {
    if (step.kind === 'input') {
      device.actions.push(step.text);
      field.value = step.text;
    } else if (step.kind === 'tap') {
      device.actions.push(target.id);
      if (target.id === 'search_bar') view.controls = [field, text('search_button', '搜索', 10, 'Button', 310, 80)];
      if (target.id === 'search_button') view.controls = results;
    } else assert.fail(step.kind);
  };
  const { result, recorded } = await run(device, 'Display text only', [], { platform: 'android', collection });
  assert.equal(result.status, 'succeeded', JSON.stringify({ result, actions: device.actions }));
  assert.equal(result.modelCalls, 0);
  assert.deepEqual(result.items.map(i => i.title), title);
  assert.deepEqual(device.actions, ['search_bar', collection.query, 'search_button']);
  assert.equal(recorded.find(step => step.action === 'verifiedSearch').query, collection.query);
});

async function iconSearch() {
  const device = regularList('harmony');
  const { view, actions } = device;
  const collection = { app: view.app, query: '枕头', limit: 2, format: 'text' };
  const results = view.controls;
  const icon = text('', '', 60, 'Image', 25, 32);
  view.controls = [{ ...icon, role: 'Row', clickable: true }, { ...icon, clickable: false },
    text('latest', '推荐', 130)];
  const png = await sharp(Buffer.from('<svg width="420" height="860"><rect width="100%" height="100%" fill="white"/>' +
    '<circle cx="39" cy="74" r="11" stroke="black" fill="none" stroke-width="4"/>' +
    '<path d="M47 82 L57 92" stroke="black" stroke-width="4"/></svg>')).png().toBuffer();
  device.screenshot = async () => png;
  const field = { ...text('search_input', '', 10, 'TextArea'), editable: true, focused: true, value: '' };
  device.perform = async (step, _before, target) => {
    actions.push(step.kind === 'input' ? step.text : target?.id ?? step.kind);
    if (step.kind === 'input') field.value = step.text;
    else if (step.kind === 'tap' && step.point) {
      assert.ok(step.point.x < .14 && step.point.y < .12);
      view.controls = [field, text('submit', '搜索', 10, 'Text', 310, 80)];
    } else if (target?.id === 'submit' && field.value === collection.query) view.controls = results;
    else assert.fail('unexpected navigation');
  };
  const locator = async (messages, tools, _deadline, count) => {
    count();
    assert.deepEqual(tools, []);
    assert.match(messages[0].content[1].text, /搜索/);
    assert.doesNotMatch(messages[0].content[1].text, /枕头|推荐|inventory/);
    return { role: 'assistant', content: '[98,88]', tool_calls: [] };
  };
  const options = { collection, images: true, ocr: async () => [], vision: { locator, locatorFormat: 'point-1000' } };
  return { device, options };
}

test('a ranked task can locate an anonymous toolbar icon, verify the query and read the list without feed swipes', async () => {
  const { device, options } = await iconSearch();
  const { result, recorded, seen } = await run(device, '查找商品', [], options);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(seen.length, 0);
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(device.actions, ['tap', '枕头', 'submit']);
  assert.deepEqual(result.items.map(item => item.title), title);
  assert.deepEqual(recorded.slice(0, 2).map(step => step.action), ['tapImage', 'verifiedSearch']);
});

test('guide-driven ranked recovery can only request the scoped lookup and tap its current ref', async () => {
  const { device, options } = await iconSearch();
  options.vision.guidance = { name: 'guide', markdown: 'Check the toolbar.' };
  const { result, seen } = await run(device, '查找商品', [
    (_ref, obs, tools) => {
      assert.ok(!tools.some(t => ['tap', 'tap_visual', 'swipe'].includes(t.function.name)));
      const lookup = tools.find(t => t.function.name === 'locate');
      const [description] = lookup.function.parameters.properties.description.enum;
      assert.equal(validateCall(tools, 'locate', JSON.stringify({ observationId: obs.observationId,
        description: '其他图标' })), 'INVALID_ARGUMENTS');
      return ['locate', { description }];
    },
    (_ref, obs, tools) => {
      const hit = obs.screenText.find(c => c.source === 'located');
      const tap = tools.find(t => t.function.name === 'tap');
      assert.deepEqual(tap.function.parameters.properties.target.enum, [hit.ref]);
      return ['wait', {}];
    },
    (_ref, obs, tools) => {
      assert.ok(!obs.screenText.some(c => c.source === 'located'));
      assert.ok(!tools.some(t => ['tap', 'tap_visual', 'swipe'].includes(t.function.name)));
      timeout();
    },
  ], options);
  assert.equal(result.reason, 'TIME_BUDGET', JSON.stringify(result));
  assert.equal(seen.length, 3);
  assert.deepEqual(device.actions, []);
});

test('a conflicting native entry, disabled images or a locator miss never authorize tapping or scrolling the feed', async () => {
  for (const mode of ['ambiguous', 'off', 'miss', 'stale']) {
    const { device, options } = await iconSearch();
    const lookup = options.vision.locator;
    let calls = 0;
    const conflict = () => device.view.controls.push(text('search', '搜索', 24), text('search_box', '搜索框', 70));
    if (mode === 'ambiguous') conflict();
    if (mode === 'off') options.images = false;
    options.vision.locator = async (...args) => {
      calls++;
      const reply = await lookup(...args);
      if (mode === 'stale') conflict();
      return mode === 'miss' ? { ...reply, content: '[-1,-1]' } : reply;
    };
    const { result, recorded } = await run(device, '查找商品', [(_ref, obs, tools) => {
      assert.ok(!tools.some(t => ['tap', 'tap_visual', 'locate', 'swipe'].includes(t.function.name)), mode);
      if (mode === 'miss') assert.equal(obs.locationStatus, 'VISUAL_TARGET_UNCLEAR');
      timeout();
    }], options);
    assert.equal(result.reason, 'TIME_BUDGET', JSON.stringify({ mode, result }));
    assert.equal(calls, ['miss', 'stale'].includes(mode) ? 1 : 0);
    assert.deepEqual(device.actions, []);
    assert.deepEqual(recorded, []);
  }
});

function homeSearch() {
  const bar = { ...text('app:id/title_search_bar', '搜索', 66, 'android.widget.RelativeLayout', 10, 400), clickable: false };
  const body = { ...text('', '', 66, 'android.view.View', 52, 275), clickable: true };
  const button = { ...text('', '搜索', 66, 'android.widget.TextView', 337, 70), clickable: true };
  return [bar, body, button];
}

test('a home search bar and its trailing submit open the editor before searching the requested words', async () => {
  const device = regularList('android');
  const { view } = device;
  const collection = { app: view.app, query: '枕头', limit: 2, format: 'text' };
  const results = view.controls;
  const [bar, body, submit] = homeSearch();
  view.controls = [bar, body, submit];
  const field = { ...text('search_input', '', 10, 'EditText'), editable: true, focused: true, value: '推荐词' };
  device.perform = async (step, _before, node) => {
    device.actions.push(step.kind === 'input' ? step.text : node.id);
    if (step.kind === 'input') field.value = step.text;
    else if (node.id === bar.id) view.controls = [field, { ...submit, bounds: { ...submit.bounds, y: 10 } }];
    else {
      assert.equal(field.value, collection.query);
      view.controls = results;
    }
  };
  const snapshot = device.snapshot;
  let reads = 0;
  device.snapshot = async () => {
    const current = await snapshot();
    if (++reads === 2) current.controls.push(text('second_search_box', '搜索框', 125));
    return current;
  };
  const { result, recorded, outcomes } = await run(device, '搜枕头，给我前两个结果', [], { platform: 'android', collection });
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.deepEqual(device.actions, [bar.id, collection.query, '']);
  assert.deepEqual(result.items.map(i => i.title), title);
  assert.equal(recorded[0].id, bar.id);
  assert.equal(recorded.find(step => step.action === 'verifiedSearch').query, collection.query);
});

test('after a scoped search the model can dismiss the editor and return to the app list without resubmitting', async () => {
  const device = regularList('android');
  const { view, actions } = device;
  const collection = { app: view.app, query: '枕头', limit: 2 };
  const results = view.controls;
  const editor = [
    { ...text('search_input', '', 10, 'EditText'), editable: true, focused: true, value: '枕头' },
    text('search_button', '搜索', 10, 'Button', 310, 80),
  ];
  view.window = 'scoped';
  view.controls = editor;
  device.perform = async step => {
    if (step.kind === 'swipe') {
      actions.push('seek');
      return;
    }
    actions.push(step.kind);
    view.controls = [text('subheading', '本店推荐', 150)];
  };
  device.dismissKeyboard = async () => {
    actions.push('dismiss');
    throw Error('KEYBOARD_DISMISS_UNVERIFIED');
  };
  device.back = async () => {
    actions.push('back');
    if (view.window === 'scoped' && view.controls !== editor) view.controls = editor;
    else if (view.window === 'scoped') {
      view.window = 'detail';
      view.controls = [text('', '搜索', 12, 'Button', 300, 35), text('shop', '店铺详情', 120)];
    } else {
      view.window = 'list';
      view.controls = results;
    }
  };
  const choices = [['back', {}], (_ref, obs, tools) => {
    assert.ok(!tools.some(t => ['verified_search', 'input_text', 'tap'].includes(t.function.name)));
    return ['dismiss_keyboard', {}];
  }, (_ref, obs, tools) => {
    assert.equal(obs.lastBlocker.outcome, 'KEYBOARD_DISMISS_UNVERIFIED');
    assert.ok(!tools.some(t => t.function.name === 'dismiss_keyboard'));
    return ['back', {}];
  }, ['back', {}]];
  const { result, outcomes } = await run(device, '搜索并读取前两件', choices, { platform: 'android', collection });
  assert.equal(result.status, 'succeeded', JSON.stringify({ result, actions, outcomes }));
  assert.deepEqual(result.items.map(i => i.title), title);
  assert.deepEqual(actions, ['tap', 'back', 'dismiss', 'back', 'back', 'seek']);
});

test('separate search entries, a submit covering the center and a second bar remain ambiguous', () => {
  const { view } = regularList('android');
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

test('an additional search entry appearing at dispatch invalidates a previously unique bar', async () => {
  const device = regularList('android');
  const { view } = device;
  const collection = { app: view.app, query: '枕头', limit: 2 };
  view.controls = homeSearch();
  const snapshot = device.snapshot;
  let reads = 0;
  device.snapshot = async () => {
    if (++reads === 2) view.controls.push(text('second_search_box', '搜索框', 125));
    return snapshot();
  };
  const { result, outcomes } = await run(device, '搜枕头，取前两个结果', [(_ref, _obs, tools) => {
    assert.ok(!tools.some(t => t.function.name === 'tap'));
    timeout();
  }], { platform: 'android', collection });
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.deepEqual(device.actions, []);
});

for (const stale of [false, true]) test('ranked JSON names preserve verified items across detail navigation, stale Back = ' + stale, async () => {
  const app = 'com.dianping.v1';
  const query = '羊肉粉';
  const clipped = '老巷羊肉粉(南城';
  const titles = ['老巷羊肉粉(南城老街店)', '西街羊肉粉', '东街小馆'];
  const node = (role, box, attrs = '', children = '') =>
    `<node package="${app}" class="android.widget.${role}" bounds="${box}" ${attrs}>${children}</node>`;
  const label = (name, value, box) => node('TextView', box, `resource-id="${name}" text="${value}"`);
  const row = (name, y) => node('FrameLayout', `[0,${y}][420,${y + 220}]`, '',
    label('item_title', name, `[80,${y + 10}][380,${y + 42}]`) +
    label('item_price', '¥15', `[80,${y + 60}][132,${y + 90}]`));
  const list = names => label('search_keyword', query, '[12,10][360,43]') +
    node('ListView', '[0,110][420,860]', '', node('FrameLayout', '[0,110][420,860]', '',
      node('ListView', '[0,110][420,860]', 'resource-id="results_list"', row(names[0], 120) + row(names[1], 360))));
  const pages = {
    form: node('EditText', '[12,10][300,43]', `resource-id="search_input" text="${query}" focused="true"`) +
      label('search_button', '搜索', '[310,10][400,43]'),
    first: list([clipped, titles[1]]),
    detail: label('shop_name', titles[0], '[100,68][410,128]'),
    next: list(titles.slice(1)),
  };
  let page = 'form';
  let backChecks = 0, changeWindow = false;
  const activity = action => {
    if (stale && action === 'back' && ++backChecks <= 2) changeWindow = true;
  };
  const actions = [];
  const device = {
    foregroundApp: async () => app,
    async snapshot() {
      const layout = `<hierarchy>${pages[page]}</hierarchy>`;
      // The detail has already been read twice. Only the dispatch guard
      // sees the transition, as happens when the page finishes loading.
      const changed = changeWindow;
      changeWindow = false;
      return { app, window: changed ? 'transition' : page, width: 420, height: 860, rotation: 0, layout,
        controls: xmlControls('android', layout, app, 420, 860) };
    },
    async perform(step, _view, control) {
      if (step.kind === 'swipe') {
        assert.equal(page, 'first');
        assert.ok(step.from.y > step.to.y);
        actions.push('scroll');
        page = 'next';
        return;
      }
      assert.equal(step.kind, 'tap');
      actions.push(control.labels[0]);
      page = control.labels[0] === '搜索' ? 'first' : 'detail';
    },
    async back() { actions.push('back'); page = 'first'; },
  };
  const message = '打开大众点评，搜索羊肉粉，滚动屏幕获取前3个结果的店铺名称，内容可以通过截图或其他手段获取，返回json列表';
  const plan = await extractChatTask(message, undefined, async (messages, _tools, _deadline, count) => {
    count();
    const { observationId } = JSON.parse(messages.at(-1).content);
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'plan', function: {
      name: 'ranked_search', arguments: JSON.stringify({ observationId, app: '大众点评', query, limit: 3, format: 'json' }),
    } }] };
  }, Date.now() + 5000, () => {}, () => {});
  assert.equal(plan.modelCalls, 1);
  assert.ok(plan.collection);
  const recover = (_ref, obs, tools) => {
    assert.equal(obs.lastBlocker.outcome, 'STALE_OBSERVATION');
    assert.equal(obs.taskProgress.collection.items[0].title, titles[0]);
    assert.ok(tools.some(t => t.function.name === 'back'));
    assert.ok(!tools.some(t => ['finish', 'ask_user', 'input_text', 'save_item'].includes(t.function.name)));
    return ['back', {}];
  };
  const { result, recorded, outcomes, seen } = await run(device, message, stale ? [recover] : [],
    { platform: 'android', collection: plan.collection, activity });
  assert.equal(outcomes.filter(code => code === 'STALE_OBSERVATION').length, stale ? 2 : 0,
    JSON.stringify({ actions, outcomes, backChecks, seen: seen.map(o => o.lastBlocker) }));
  assert.equal(result.status, 'succeeded', JSON.stringify({ result, actions }));
  assert.equal(result.modelCalls, stale ? 1 : 0);
  assert.deepEqual(JSON.parse(result.answer), titles);
  assert.deepEqual(result.items, titles.map(title => ({ title, details: [], reviews: [] })));
  assert.deepEqual(actions, ['搜索', clipped, 'back', 'scroll']);
  assert.ok(recorded.some(step => step.action === 'check' && step.reading?.label === titles[0]));
});

test('an unnecessary request to confirm does not end a supported read task', async () => {
  const device = mock();
  const ask = ['ask_user', { message: '是否继续？' }];
  const { result, outcomes } = await run(device, task, [ask, save(0), save(1), ...open(0), ['back', {}], ...open(1)]);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.ok(outcomes.includes('FINDINGS_INCOMPLETE'));
  assert.ok(!result.replyRequested);
});

test('an explicit app ID uses the same route and requested details precede review navigation', async () => {
  const device = regularList('android');
  const perform = device.perform;
  device.perform = async (...args) => {
    await perform(...args);
    if (device.view.controls.some(c => c.id === 'name'))
      device.view.controls.push(text('address', '城区公园路 18 号', 250));
  };
  const detail = ref => ['save_item', { target: 'active_item', details: [ref('城区公园路 18 号')] }];
  const { result, seen } = await run(device, '打开test.inventory，搜索枕头，提取前两件商品的地址和评论',
    [detail, detail], { platform: 'android' });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(seen.map(observation => observation.activeItem), title);
  assert.equal(result.answer.match(/城区公园路/g).length, 2);
});

test('a changing native tab is rediscovered without dispatching twice or losing item progress', async () => {
  const device = regularList('harmony');
  let reads = 0;
  const snapshot = device.snapshot;
  device.snapshot = async () => {
    const v = await snapshot();
    if (v.controls.some(c => c.id === 'name') && ++reads > 2) v.controls[1].id = 'settled-tab';
    return v;
  };
  const perform = device.perform;
  device.perform = (step, v, n) => perform(step, v, n?.id === 'settled-tab' ? { ...n, id: 'tab' } : n);
  const { result, outcomes } = await run(device, task, []);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.deepEqual(device.actions, ['down', 'tap', 'tap', 'back', 'tap', 'tap']);
  assert.equal(result.modelCalls, 0);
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

test('login gates pause before another decision and include already verified data', async () => {
  for (const platform of ['ios', 'android', 'harmony']) {
    const device = mock();
    device.perform = async () => {
      device.view.controls = [text('msg', '登录后查看评价信息', 160), text('button', '立即登录', 240, 'Button')];
    };
    const first = await run(device, task, [save(0), tap(title[0])], { platform });
    assert.equal(first.result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
    assert.equal(first.result.replyRequested, true);
    assert.equal(first.result.modelCalls, 2);
    assert.equal(first.state.review, false);
    assert.match(first.result.answer, /云朵枕头.*¥100[\s\S]*登录/);
  }
});

test('detail controls replaced after first paint are read again before the next decision', async () => {
  const device = mock();
  const snapshot = device.snapshot;
  let initial = true;
  device.snapshot = async () => {
    const frame = await snapshot();
    if (initial && frame.window === 'item') {
      initial = false;
      frame.controls[1].id = 'loading';
    }
    return frame;
  };
  const { result, outcomes, seen } = await run(device, task, [save(0), tap(title[0]), tap('评价(418)'), review(0),
    finish, ['back', {}], save(1), ...open(1)]);
  assert.equal(result.status, 'succeeded');
  assert.ok(outcomes.includes('FINDINGS_INCOMPLETE'));
  assert.equal(seen.some(obs => obs.controls.some(c => c.id === 'loading')), false);
  assert.ok(!outcomes.includes('STALE_OBSERVATION'));
  assert.deepEqual(device.actions, ['tap', 'tap', 'back', 'tap', 'tap']);
});

test('a new verified reading supersedes a missed exploratory swipe, never a required gesture', async () => {
  for (const required of [false, true]) {
    const device = mock();
    const miss = () => {
      device.view.window = 'changed';
      return ['swipe', { direction: 'down' }];
    };
    const request = '列出前两件商品的信息' + (required ? '，还要向下滑动' : '');
    const { result, outcomes } = await run(device, request, [miss, save(0), save(1), finish, timeout]);
    assert.ok(outcomes.includes('STALE_OBSERVATION'));
    assert.equal(result.status, required ? 'needs_review' : 'succeeded', result.reason);
    if (required) assert.match(result.answer, /向下滑动/);
  }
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

test('a shorter service deadline leaves time for a resumable reply and the last saved item', async () => {
  const device = mock();
  const deadline = Date.now() + 300_000;
  const { result, state } = await run(device, task, [save(0), (_ref, _obs, _tools, limit) => {
    assert.equal(limit, deadline);
    throw Error('TIME_BUDGET');
  }], { deadline });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(result.replyRequested, false);
  assert.match(result.answer, /云朵枕头.*¥100[\s\S]*继续/);
  assert.equal(state.review, false);
  assert.equal(state.goals.findings.items.length, 1);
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
    { capabilities: {} }, [], { active: title[0], needsReviews: true });
  const prompt = conversationContext({ controls: native.controls, screenText: [], observationId: 't1' },
    { dialogue: [{ user: task }], savedNotes: [] }, tools, [], 8500);
  const fields = prompt.tools.find(t => t.function.name === 'save_item').function.parameters.properties;
  const visible = prompt.screen.controls.map(c => c.ref);
  assert.ok(visible.length < native.controls.length);
  assert.deepEqual(fields.details.items.enum, visible);
  assert.deepEqual(fields.reviews.items.enum, visible);
  assert.ok(fields.target.enum.includes('active_item'));
  for (const details of [['n999'], [visible[0], visible[0]], [42], 'n1', visible.slice(0, 9)]) {
    assert.equal(validateCall(prompt.tools, 'save_item', JSON.stringify({
      observationId: 't1', target: 'active_item', details,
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
  assert.deepEqual(recorded.filter(r => r.action === 'checkScreenText').map(r => r.text), title);
});

test('a distant OCR price cannot be attributed to the first item on an unstructured screen', async () => {
  const device = mock();
  device.view.controls = [];
  const png = await sharp({ create: { width: 420, height: 860, channels: 3, background: 'white' } }).png().toBuffer();
  device.screenshot = async () => png;
  const ocr = async () => [title[0], '¥101', title[1], '¥100'].map((text, i) => ({
    text, x: 0.3, y: 0.1 + i * 0.2, confidence: 0.98,
  }));
  const { result, outcomes, recorded } = await run(device, '提取前两件商品的价格', [save(0), finish, finish, finish, timeout], { ocr });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.ok(outcomes.includes('FINDING_UNVERIFIED'));
  assert.deepEqual(recorded, []);
});
