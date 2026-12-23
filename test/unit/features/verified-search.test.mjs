import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import sharp from 'sharp';
import { requestedSearch } from '../../../dist/ai/conversation/legacy-goals.js';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { harmonyView, xmlControls } from '../../../dist/perception/layout/native.js';
import {
  confirmedSearchResult, executeVerifiedSearch, firstSearchResult,
  searchBaseline, searchForm, searchResultHeader,
} from '../../../dist/features/search/verified-search.js';

const app = 'example.search', id = 'android:search-test';
const request = '把搜索框里的「猫咪」改成「橘猫」再搜索，读出实际搜索词和第一条结果。';

const term = '黑神话';
function harmonyFeed({ edit = false, query = term, fieldId = '', cards = true, notice = '', listId = '' } = {}) {
  const node = (type, bounds, text = '', children = [], attrs = {}) => ({
    attributes: { type, bounds, text, ...attrs }, children,
  });
  const row = (y, labels) => node('List', `[0,${y}][1216,${y + 80}]`, '', labels.map((label, i) =>
    node('Text', `[${i * 200},${y}][${i * 200 + 160},${y + 60}]`, label)));
  const children = edit ? [
    node('TextInput', fieldId ? '[176,126][844,230]' : '[176,126][876,230]', query, [],
      { id: fieldId, hint: query ? '' : '搜索', focused: 'true' }),
    node('Text', '[1010,130][1170,220]', '搜索'),
  ] : [node('Text', '[176,152][970,205]', query)];
  if (notice) children.push(node('Text', '[20,460][760,520]', notice));
  if (cards) children.push(row(250, ['全部', '用户', '商品', '图片', '视频']), row(360, ['综合', '最新']),
    node('WaterFlow', '[0,540][1216,2688]', '', [
      node('Text', '[0,600][592,680]', '黑神话的剧情分析'),
      node('Text', '[624,780][1216,960]', '聊聊黑神话的配乐'),
    ], { id: listId }));
  return harmonyView(node('Window', '[0,0][1216,2688]', '', children, { bundleName: app, focused: 'true' }), 0);
}

test('a static or editable query and independent new results are visible even without the original hierarchy', () => {
  const initial = harmonyFeed({ edit: true, query: '', cards: false });
  const baseline = searchBaseline(initial, searchForm(initial).field);
  const confirms = view => confirmedSearchResult({ ...view, layout: undefined }, baseline, term);
  assert.equal(confirms(harmonyFeed()), true);
  assert.equal(confirms(harmonyFeed({ edit: true })), true);
  assert.equal(confirms(harmonyFeed({ cards: false, notice: '暂无搜索结果' })), true);
  assert.equal(confirms(harmonyFeed({ cards: false })), false);
  assert.equal(confirms(harmonyFeed({ edit: true, cards: false })), false);
  assert.equal(confirms({ ...harmonyFeed(), app: 'example.other' }), false);
  assert.equal(confirms(harmonyFeed({ query: term + '悟空' })), false);
  assert.equal(confirms(harmonyFeed({ edit: true, query: '其他词' })), false);
  const wrong = harmonyFeed({ edit: true, query: '旧词' });
  wrong.controls.push(harmonyFeed().controls.find(c => c.labels.includes(term)));
  assert.equal(confirms(wrong), false);
  for (const notice of ['搜索历史', '搜索建议', '推荐搜索']) assert.equal(confirms(harmonyFeed({ notice })), false);
  for (const listId of ['searchSuggestions', 'search_sug_list', 'history', 'recommendations'])
    assert.equal(confirms(harmonyFeed({ listId })), false);
  const old = harmonyFeed({ edit: true, query: '旧词' });
  assert.equal(confirmedSearchResult(harmonyFeed(), searchBaseline(old, searchForm(old).field), term), false);
  const result = harmonyFeed();
  assert.equal(firstSearchResult(result, searchResultHeader(result, baseline, term)), undefined);
});

test('inline suggestions can follow real results but never serve as search evidence', () => {
  const before = harmonyFeed({ edit: true, query: '', cards: false });
  const baseline = searchBaseline(before, searchForm(before).field);
  for (const [heading, y, edit, expected] of [
    ['大家都在搜', 1100, false, true], ['大家都在搜', 500, false, false],
    ['大家都在搜', 1100, true, false], ['搜索历史', 1100, false, false],
  ]) {
    const feed = harmonyFeed({ notice: heading, edit });
    feed.controls.find(c => c.labels[0] === heading).bounds.y = y;
    assert.equal(confirmedSearchResult(feed, baseline, term), expected);
  }
});

test('verifiedSearch checks a static query twice without retyping or submitting twice', async () => {
  for (const mode of ['tap', 'replaced', 'auto', 'auto-unverified']) {
    const actions = [];
    let reads = 0;
    const device = {
      async snapshot() {
        if (actions.includes('tap') || (actions.length && mode.startsWith('auto'))) {
          reads++;
          return harmonyFeed();
        }
        return harmonyFeed({ edit: true, query: actions.length ? term : '', cards: false,
          fieldId: actions.length && mode === 'replaced' ? 'newId' : '' });
      },
      async perform(step) {
        actions.push(step.kind);
        if (step.kind === 'input' && ['auto-unverified', 'replaced'].includes(mode)) throw Error('INPUT_NOT_VERIFIED');
      },
    };
    const result = await executeVerifiedSearch(device, 'harmony:fixture', await device.snapshot(),
      { query: term, firstResult: false }, new AbortController().signal);
    assert.equal(result.query, term, mode);
    assert.ok(reads >= 2);
    assert.deepEqual(actions, mode.startsWith('auto') ? ['input'] : ['input', 'tap']);
  }
});

test('a shrinking search editor excludes adjacent toolbar text only outside its submitted bounds', async () => {
  for (const overlap of [false, true]) {
    const actions = [];
    const device = {
      async snapshot() {
        if (!actions.includes('tap')) {
          const v = harmonyFeed({ edit: true, query: actions.length ? term : '', cards: false, fieldId: 'search_input' });
          if (!actions.length) searchForm(v).field.bounds.width = 990;
          return v;
        }
        const result = harmonyFeed();
        const title = result.controls.find(c => c.labels[0] === term);
        result.controls.push({ ...title, labels: ['地图'], bounds: {
          ...title.bounds, x: overlap ? 780 : 1010, width: 92,
        } });
        return result;
      },
      async perform(step) { actions.push(step.kind); },
    };
    const result = await executeVerifiedSearch(device, 'harmony:resize', await device.snapshot(),
      { query: term, firstResult: false }, new AbortController().signal);
    if (overlap) assert.equal(result.reason, 'SEARCH_RESULTS_UNVERIFIED');
    else assert.deepEqual(result, { query: term });
    assert.deepEqual(actions, ['input', 'tap']);
  }
});

test('an ambiguous replacement or a newly edited value cannot trigger another write or submit', async () => {
  for (const mode of ['wrong', 'ambiguous', 'window', 'changed']) {
    const actions = [];
    const device = {
      async snapshot() {
        if (!actions.length) return harmonyFeed({ edit: true, query: '', cards: false });
        const v = harmonyFeed({ edit: true, query: mode === 'wrong' ? '其他词' : term, fieldId: 'newId', cards: false });
        if (mode === 'ambiguous') v.controls.push({ ...searchForm(v).field, id: 'other' });
        if (mode === 'window') v.window = 'new-window';
        if (mode === 'changed') return harmonyFeed({ edit: true, cards: false, query: '新内容' });
        return v;
      },
      async perform(step) { actions.push(step.kind); throw Error('INPUT_NOT_VERIFIED'); },
    };
    const result = await executeVerifiedSearch(device, 'harmony:fixture', await device.snapshot(),
      { query: term, firstResult: false }, new AbortController().signal);
    assert.equal(result.reason, 'SEARCH_NOT_SUBMITTED', mode);
    assert.deepEqual(actions, ['input'], mode);
  }
});

function harmonyPage(query, title, listId = 'searchResults') {
  const node = (type, id, bounds, text = '', children = []) => ({ attributes: { type, id, bounds, text }, children });
  const row = (y, text) => node('ListItem', 'row', `[0,${y}][200,${y+40}]`, '', [
    node('Text', 'resultTitle', `[0,${y}][200,${y+30}]`, text),
  ]);
  return harmonyView({
    attributes: { bundleName: app, focused: 'true', bounds: '[0,0][200,400]' },
    children: [
      node('SearchField', 'query', '[10,10][140,50]', query),
      node('Button', 'submit', '[150,10][200,50]', '搜索'),
      node('List', listId, '[0,70][200,400]', '', [row(160, '第二条'), row(90, title)]),
    ],
  }, 0);
}

test('Harmony result lists use visible geometry and stable native titles', async () => {
  let query = '旧词', title = '旧结果';
  const actions = [];
  const device = {
    snapshot: async () => harmonyPage(query, title),
    perform: async step => {
      actions.push(step.kind);
      if (step.kind === 'input') query = step.text;
      if (step.kind === 'tap') title = '新结果';
    },
  };
  const result = await executeVerifiedSearch(device, 'harmony:fixture', await device.snapshot(),
    { query: '新词', firstResult: true }, new AbortController().signal);
  assert.deepEqual(result, { query: '新词', first: '新结果' });
  assert.deepEqual(actions, ['input', 'tap']);
  const suggestions = harmonyPage(query, title, 'suggestions');
  assert.equal(firstSearchResult(suggestions, searchForm(suggestions).field), undefined);
  const initial = { ...await device.snapshot(), layout: undefined };
  assert.equal((await executeVerifiedSearch(device, 'harmony:fixture', initial, { query: '新词', firstResult: true },
    new AbortController().signal)).reason, 'SEARCH_LAYOUT_UNAVAILABLE');
  assert.deepEqual(actions, ['input', 'tap']);
});

test('iOS tables and Android lists expose the same result title', () => {
  const layout = `<XCUIElementTypeApplication>
    <node type="XCUIElementTypeTable" name="results" x="0" y="80" width="200" height="300">
      <node type="XCUIElementTypeCell" x="0" y="90" width="200" height="70">
        <node type="XCUIElementTypeStaticText" name="title" label="First" x="0" y="90" width="180" height="20"/>
      </node>
    </node></XCUIElementTypeApplication>`;
  const view = page('query', 'First');
  const field = searchForm(view).field;
  assert.equal(firstSearchResult(view, field), 'First');
  assert.equal(firstSearchResult({ ...view, layout }, field), 'First');
});

test('a static query on an iOS result page still needs a new, stable first card', async () => {
  function iosPage(query, submitted, title) {
    const role = submitted ? 'StaticText' : 'SearchField';
    const layout = `<XCUIElementTypeApplication>
      <node type="XCUIElementType${role}" visible="true" name="query" label="${query}" value="${query}" x="10" y="10" width="130" height="40"/>
      <node type="XCUIElementTypeButton" visible="true" name="submit" label="Search" x="150" y="10" width="50" height="40"/>
      <node type="XCUIElementTypeTable" visible="true" name="results" x="0" y="80" width="200" height="300">
        <node type="XCUIElementTypeCell" visible="true" x="0" y="90" width="200" height="70">
          <node type="XCUIElementTypeStaticText" visible="true" name="title" label="${title}" x="0" y="90" width="180" height="20"/>
        </node>
      </node></XCUIElementTypeApplication>`;
    return { app, window: submitted ? 'results' : 'editor', width: 200, height: 400, rotation: 0,
      controls: xmlControls('ios', layout, app, 200, 400), layout };
  }
  let query = 'Old', submitted = false, reads = 0;
  const actions = [];
  const device = {
    snapshot: async () => iosPage(query, submitted, submitted && ++reads > 2 ? 'New title' : 'Old title'),
    async perform(step) {
      actions.push(step.kind);
      if (step.kind === 'input') query = step.text;
      if (step.kind === 'tap') submitted = true;
    },
  };
  const result = await executeVerifiedSearch(device, 'ios:fixture', await device.snapshot(),
    { query: 'New', firstResult: true }, new AbortController().signal);
  assert.deepEqual(result, { query: 'New', first: 'New title' });
  assert.equal(reads, 4);
  assert.deepEqual(actions, ['input', 'tap']);
});

function page(query, title, listId = 'search_results') {
  const node = (role, name, bounds, attrs = '', children = '') =>
    `<node class="android.${role}" package="${app}" resource-id="${app}:id/${name}" bounds="${bounds}" ${attrs}>${children}</node>`;
  const row = (text, x) => node('widget.FrameLayout', 'row', `[${x},80][${x + 98},230]`, '',
    node('widget.TextView', 'desc', `[${x},160][${x + 98},200]`, `text="${text}"`));
  const layout = '<hierarchy>' + node('widget.FrameLayout', 'root', '[0,0][200,400]', '',
    node('widget.EditText', 'query', '[10,10][140,50]', `text="${query}" focused="true"`) +
    node('widget.TextView', 'submit', '[150,10][200,50]', 'text="搜索" clickable="true"') +
    (title ? node('widget.ListView', listId, '[0,70][200,400]', '', row(title, 0) + row('右侧第二条', 100)) : '')) + '</hierarchy>';
  return { app, window: 'search', width: 200, height: 400, rotation: 0, layout, screen: { page: 'other' },
    controls: xmlControls('android', layout, app, 200, 400) };
}
function phone({ refuseInput = false, staleResults = false } = {}) {
  return { query: '猫咪', title: '旧词的第一条', actions: [], reads: 0,
    async snapshot() {
      if (this.actions.includes('tap') && ++this.reads > 1 && !staleResults) this.title = '左上角的橘猫打哈欠';
      return page(this.query, this.title);
    },
    async perform(step, view, control) {
      this.actions.push(step.kind);
      if (step.kind === 'input') { if (!refuseInput) this.query = step.text; }
      else { assert.equal(step.kind, 'tap'); assert.equal(control.id, app + ':id/submit'); }
    },
  };
}
async function conversation(device, choose, task = request, useImages = false, timeout = 6000) {
  const records = [];
  const progress = [];
  const outcomes = [];
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const choice = choose(obs, tools.map(t => t.function.name), messages);
    if (typeof choice === 'string') return { role: 'assistant', content: choice, tool_calls: [] };
    const [name, args] = choice;
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const dialogue = typeof task === 'string' ? [{ user: task }] : task;
  const result = await runConversation(device, id, 'android', dialogue, decide, new AbortController().signal,
    async s => records.push(s), (name, status) => { progress.push(name); outcomes.push(status); }, () => true, undefined, useImages,
    undefined, undefined, undefined, undefined, Date.now() + timeout);
  return { result, records, progress, outcomes };
}
const finish = () => ['finish', { evidence: 'foreground', message: '已完成。' }];
const submit = () => ['verified_search', { query: '橘猫' }];
function search(obs) {
  if (obs.observationId === 't1') return submit();
  const field = obs.controls.find(c => c.editable);
  const card = obs.controls.find(c => c.label === '左上角的橘猫打哈欠');
  return field?.value === '橘猫' && card
    ? ['finish', { evidence: card.ref, message: `实际搜索词为「${field.value}」，第一条是「${card.label}」。` }]
    : ['ask_user', { message: `搜索框显示「${field?.value}」，请核对当前页面。` }];
}

test('legacy checkpoints preserve explicitly requested search terms', () => {
  assert.deepEqual(requestedSearch(request), { query: '橘猫', firstResult: true });
  assert.deepEqual(requestedSearch('先在搜索框实际输入咖啡，再点搜索提交。'), { query: '咖啡', firstResult: false });
  assert.deepEqual(requestedSearch('Replace "tea" with "iced coffee" and click Search. Read the first result.'),
    { query: 'iced coffee', firstResult: true });
  assert.equal(requestedSearch('把搜索框改成「橘猫」，不要点搜索。'), undefined);
  assert.equal(requestedSearch('把搜索框改成「橘猫」，读出框里的词。'), undefined);
  assert.equal(requestedSearch('不要把搜索框里的「咖啡」改成「奶茶」再搜索。'), undefined);
});

test('equivalent replacement verbs require the same verified submission and respect a request not to submit', () => {
  for (const verb of ['改成', '改为', '换成', '换为', '替换成', '替换为']) {
    assert.deepEqual(requestedSearch(request.replace('改成', verb)), { query: '橘猫', firstResult: true });
    assert.equal(requestedSearch('把搜索词' + verb + '「橘猫」，不要点搜索。'), undefined);
  }
});

test('an unverified ordinary edit cannot be followed by submission of the old query', async () => {
  for (const task of [request.replace('改成', '换为'), '搜索框原来是「猫咪」，请填入「橘猫」后点击搜索，读出第一条结果。']) {
    const d = phone();
    const perform = d.perform.bind(d);
    d.perform = async (step, view, control) => {
      if (step.kind === 'input') {
        d.actions.push('input');
        throw Error('INPUT_NOT_VERIFIED');
      }
      return perform(step, view, control);
    };
    const { result, records, outcomes } = await conversation(d, obs => {
      if (!d.actions.length) return ['input_text', { target: obs.controls.find(c => c.editable).ref, text: '橘猫' }];
      if (obs.observationId === 't2') return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
      return finish();
    }, task);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.reason, 'INPUT_NOT_VERIFIED');
    assert.ok(outcomes.includes('INPUT_NOT_VERIFIED'));
    assert.ok(result.modelCalls > 1);
    assert.deepEqual(d.actions, ['input']);
    assert.deepEqual(records, []);
  }
});

test('a failed ordinary edit still allows choosing the requested suggestion and submitting its verified value', async () => {
  const d = phone();
  const read = d.snapshot.bind(d), perform = d.perform.bind(d);
  d.snapshot = async () => {
    const v = await read();
    v.controls.push({ ...v.controls.find(c => c.id.endsWith('/submit')), id: 'suggestion', labels: ['橘猫'],
      bounds: { x: 0, y: 60, width: 150, height: 20 } });
    return v;
  };
  d.perform = async (step, view, node) => {
    if (step.kind === 'input') { d.actions.push('input'); throw Error('INPUT_NOT_VERIFIED'); }
    if (node.id === 'suggestion') { d.actions.push('suggestion'); d.query = '橘猫'; return; }
    await perform(step, view, node);
  };
  const { result } = await conversation(d, obs => {
    if (!d.actions.length) return ['input_text', { target: obs.controls.find(c => c.editable).ref, text: '橘猫' }];
    if (!d.actions.includes('suggestion')) return ['tap', { target: obs.controls.find(c => c.id === 'suggestion').ref }];
    if (!d.actions.includes('tap')) return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
    return finish();
  }, '请选择联想词「橘猫」后点击搜索。');
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(d.actions, ['input', 'suggestion', 'tap']);
});

test('a model may report the actual visible query without the host inventing a submission', async () => {
  const d = phone();
  const { result, records } = await conversation(d, obs => {
    const current = obs.controls.find(c => c.editable);
    return ['finish', { evidence: current.ref, message: `当前是「${current.value}」，未提交新词。` }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, '当前是「猫咪」，未提交新词。');
  assert.deepEqual(records.map(r => r.action), ['check']);
  assert.deepEqual(d.actions, []);
});

test('the model can inspect a refreshed first card after a verified search', async () => {
  const d = phone();
  const { result, records } = await conversation(d, search);
  assert.equal(result.status, 'succeeded');
  assert.match(result.answer, /橘猫/);
  assert.match(result.answer, /左上角的橘猫打哈欠/);
  assert.deepEqual(d.actions, ['input', 'tap']);
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(records.map(r => r.action), ['verifiedSearch', 'check']);
});

test('when the field stays on the old word, search is not submitted and the conversation reports the actual value', async () => {
  const d = phone({ refuseInput: true });
  const { result, records, outcomes } = await conversation(d, search);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.replyRequested, true);
  assert.ok(outcomes.includes('SEARCH_NOT_SUBMITTED'));
  assert.equal(result.modelCalls, 2);
  assert.match(result.answer, /猫咪/);
  assert.deepEqual(d.actions, ['input']);
  assert.equal(records.length, 0);
});

test('progress is localized and the host preserves the answer supplied by the model', async () => {
  const task = 'Replace "猫咪" with "橘猫" and click Search. Read the first result.';
  const english = await conversation(phone(), obs => {
    const choice = search(obs);
    if (choice[0] === 'finish') choice[1].message = 'I found “左上角的橘猫打哈欠” for “橘猫”.';
    return choice;
  }, task);
  const chinese = await conversation(phone(), search);
  assert.equal(english.result.status, 'succeeded');
  assert.equal(english.result.answer, 'I found “左上角的橘猫打哈欠” for “橘猫”.');
  assert.ok(english.progress.includes('Verify the query and search for “橘猫”'));
  assert.equal(english.result.modelCalls, 2);
  assert.deepEqual(english.records.map(r => r.action), ['verifiedSearch', 'check']);
  assert.deepEqual(english.records, chinese.records);
});

test('a correct query and a successful search click cannot validate the previous results', async () => {
  const d = phone({ staleResults: true });
  const { result, records, outcomes } = await conversation(d, search);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.replyRequested, true);
  assert.equal(result.modelCalls, 2);
  assert.ok(outcomes.includes('SEARCH_RESULTS_UNVERIFIED'));
  assert.deepEqual(records, []);
  assert.ok(d.reads > 5);
  assert.deepEqual(d.actions, ['input', 'tap']);
  assert.doesNotMatch(result.answer, /旧词的第一条/);
});

test('after an inconclusive receipt the model can cite late results without repeating the submission', async () => {
  const d = phone({ staleResults: true });
  const read = d.snapshot.bind(d);
  d.snapshot = async () => {
    if (d.reads === 5) d.title = '左上角的橘猫打哈欠';
    return read();
  };
  const { result, records, outcomes } = await conversation(d, search, request, false, 6000);
  assert.equal(result.status, 'succeeded');
  assert.match(result.answer, /左上角的橘猫打哈欠/);
  assert.deepEqual(d.actions, ['input', 'tap']);
  assert.ok(outcomes.includes('SEARCH_RESULTS_UNVERIFIED'));
  assert.deepEqual(records.map(r => r.action), ['check']);
});

test('a repeated search tool call cannot resubmit the same query after an inconclusive read', async () => {
  const d = phone({ staleResults: true });
  const { result, records, outcomes } = await conversation(d, obs =>
    ['t1', 't2'].includes(obs.observationId) ? submit() : ['ask_user', { message: '请核对当前搜索结果。' }]);
  assert.equal(result.replyRequested, true);
  assert.equal(result.modelCalls, 3);
  assert.ok(outcomes.includes('SEARCH_RESULTS_UNVERIFIED'));
  assert.ok(outcomes.includes('INPUT_ALREADY_ATTEMPTED'));
  assert.deepEqual(records, []);
  assert.deepEqual(d.actions, ['input', 'tap']);
});

test('observing an already matching editor cannot reset a previous submit receipt', async () => {
  const d = phone({ staleResults: true });
  const { result, records, outcomes } = await conversation(d, obs => {
    if (obs.observationId === 't1') return submit();
    if (obs.observationId === 't2') return ['input_text', { target: obs.controls.find(c => c.editable).ref, text: '橘猫' }];
    if (obs.observationId === 't3') return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
    return ['ask_user', { message: '请核对搜索结果。' }];
  });
  assert.equal(result.replyRequested, true);
  assert.equal(outcomes[0], 'SEARCH_RESULTS_UNVERIFIED');
  assert.deepEqual(d.actions, ['input', 'tap']);
  assert.ok(records.every(s => s.action === 'check'));
});

for (const [kind, settings, initial, expectedActions] of [
  ['repeat input', { refuseInput: true }, 'SEARCH_NOT_SUBMITTED', ['input']],
  ['submit old value', { refuseInput: true }, 'SEARCH_NOT_SUBMITTED', ['input']],
  ['repeat submit', { staleResults: true }, 'SEARCH_RESULTS_UNVERIFIED', ['input', 'tap']],
]) {
  test('native tools honor a failed compound search receipt for ' + kind, async () => {
    const d = phone(settings);
    const { result, records, outcomes } = await conversation(d, obs => {
      if (obs.observationId === 't1') return submit();
      if (obs.observationId === 't2') {
        assert.equal(obs.lastBlocker.outcome, initial);
        if (kind === 'repeat input')
          return ['input_text', { target: obs.controls.find(c => c.editable).ref, text: '橘猫' }];
        return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
      }
      return ['ask_user', { message: '请核对手机画面。' }];
    });
    assert.equal(result.replyRequested, true);
    assert.equal(result.modelCalls, 3);
    assert.equal(outcomes[0], initial);
    assert.ok(['INPUT_ALREADY_ATTEMPTED', 'SEARCH_NOT_SUBMITTED'].includes(outcomes[1]));
    assert.deepEqual(records, []);
    assert.deepEqual(d.actions, expectedActions);
  });
}

test('an autocomplete row is never the first search result', () => {
  const suggestions = page('橘猫', '橘猫领养', 'search_suggestions');
  assert.equal(firstSearchResult(suggestions, searchForm(suggestions).field), undefined);
  const mixed = page('橘猫', '旧词的第一条');
  mixed.layout = mixed.layout.replace('</hierarchy>', '<node package="example.search" class="android.widget.ListView" resource-id="example.search:id/search_sug_list" bounds="[0,60][200,400]"/></hierarchy>');
  assert.equal(firstSearchResult(mixed, searchForm(mixed).field), undefined);
});

test('a first-position live card is reported ahead of a video and its viewer count is not its title', () => {
  for (const count of [11, 13]) {
    const v = page('橘猫', '占位');
    v.layout = v.layout.replace(/<node class="android.widget.TextView"[^>]*text="占位"><\/node>/u,
      `<node class="android.view.ViewGroup" package="${app}" bounds="[0,80][98,175]" content-desc="橘子日记的直播间，直播中，观众${count}人，按钮"/>`);
    assert.equal(firstSearchResult(v, searchForm(v).field), '橘子日记的直播间');
  }
});

test('the exact field value is checked again at the point of dispatch', async () => {
  const d = phone();
  let readsSinceWrite = 0;
  d.snapshot = async () => {
    if (d.query === '橘猫' && !d.actions.includes('tap') && ++readsSinceWrite === 2) {
      d.query = '猫咪';
      readsSinceWrite = 0;
    }
    return page(d.query, d.title);
  };
  const { result } = await conversation(d, search);
  assert.equal(result.status, 'needs_review');
  assert.match(result.answer, /猫咪/);
  assert.deepEqual(d.actions, ['input']);
});

test('a change of the active window invalidates stale native and visual finish evidence', async () => {
  for (const end of ['finish', 'finish_visual']) {
    const d = phone();
    const read = d.snapshot.bind(d);
    let changed = false;
    d.snapshot = async () => ({ ...await read(), window: changed ? 'other' : 'search' });
    d.screenshot = () => sharp(Buffer.from('<svg width="200" height="400"><rect width="200" height="400" fill="white"/><circle cx="100" cy="200" r="9"/></svg>')).png().toBuffer();
    const { result, records, outcomes } = await conversation(d, (obs, tools) => {
      if (!d.actions.length) return submit();
      if (changed) return ['ask_user', { message: `搜索框已变为「${obs.controls.find(c => c.editable).value}」，请核对。` }];
      if (end === 'finish_visual' && !tools.includes(end)) return ['inspect_screen', {}];
      changed = true;
      d.query = '猫咪';
      if (end === 'finish_visual') {
        assert.ok(tools.includes(end));
        return [end, { message: '已完成。', x: 0.5, y: 0.5 }];
      }
      return search(obs);
    }, request, end === 'finish_visual');
    assert.equal(result.status, 'needs_review');
    assert.ok(outcomes.includes('STALE_OBSERVATION'), end);
    assert.deepEqual(records.map(step => step.action), ['verifiedSearch']);
    assert.match(result.answer, /猫咪/);
    assert.deepEqual(d.actions, ['input', 'tap']);
  }
});

test('a pre-dispatch stale input gives the model a choice to retry or report the unchanged value', async () => {
  for (const retry of [false, true]) {
    const d = phone();
    let window = 'initial', turn = 0;
    d.snapshot = async () => ({ ...page(d.query, d.title), window });
    const { result, records, outcomes } = await conversation(d, obs => {
      const field = obs.controls.find(c => c.editable);
      turn++;
      if (turn === 1) { window = 'updated'; return ['input_text', { target: field.ref, text: '橘猫' }]; }
      if (turn === 2 && retry) return ['input_text', { target: field.ref, text: '橘猫' }];
      if (turn === 3) return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
      return ['finish', { evidence: field.ref, message: `搜索框显示「${field.value}」。` }];
    }, '请执行约好的输入和点击操作。');
    assert.equal(result.status, 'succeeded');
    assert.equal(result.answer, retry ? '搜索框显示「橘猫」。' : '搜索框显示「猫咪」。');
    assert.ok(outcomes.includes('STALE_OBSERVATION'));
    assert.deepEqual(d.actions, retry ? ['input', 'tap'] : []);
    assert.deepEqual(records.map(s => s.action), retry ? ['input', 'tap', 'check'] : ['check']);
  }
});

test('the model can submit a delayed exact field value once without repeating the write', async () => {
  const d = phone({ refuseInput: true });
  const read = d.snapshot.bind(d);
  let afterEdit = 0;
  d.snapshot = async () => {
    if (d.actions.length && ++afterEdit === 2) d.query = '橘猫';
    if (d.actions.includes('tap')) d.title = '左上角的橘猫打哈欠';
    return read();
  };
  const { result, records, outcomes } = await conversation(d, obs => {
    if (obs.observationId !== 't2') return search(obs);
    assert.equal(obs.controls.find(c => c.editable).value, '橘猫');
    return ['tap', { target: obs.controls.find(c => c.id.endsWith('/submit')).ref }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(outcomes[0], 'SEARCH_NOT_SUBMITTED');
  assert.deepEqual(d.actions, ['input', 'tap']);
  assert.deepEqual(records.map(s => s.action), ['tap', 'check']);
});

for (const [code, reads] of [['STALE_OBSERVATION', 5], ['OBSERVATION_TIMEOUT', 5], ['SENSITIVE_OR_BLOCKED_SCREEN', 1]]) {
  test('persistent ' + code + ' never resubmits a completed tap', async () => {
    const d = phone();
    const read = d.snapshot.bind(d);
    let resultReads = 0;
    d.snapshot = async () => {
      if (d.actions.includes('tap')) {
        resultReads++;
        throw Error(code);
      }
      return read();
    };
    const result = await executeVerifiedSearch(d, id, await d.snapshot(),
      { query: '橘猫', firstResult: true }, new AbortController().signal);
    assert.equal(result.reason, 'SEARCH_RESULTS_UNVERIFIED');
    assert.equal(resultReads, reads);
    assert.deepEqual(d.actions, ['input', 'tap']);
  });
}

for (const code of ['OBSERVATION_TIMEOUT', 'LAYOUT_UNAVAILABLE']) {
  test('a temporary ' + code + ' after submit only retries the result read', async () => {
    const d = phone();
    const read = d.snapshot.bind(d);
    let resultReads = 0;
    d.snapshot = async () => {
      if (d.actions.includes('tap') && ++resultReads === 1) throw Error(code + ': first result read');
      return read();
    };
    const { result } = await conversation(d, search);
    assert.equal(result.status, 'succeeded');
    assert.match(result.answer, /左上角的橘猫打哈欠/);
    assert.deepEqual(d.actions, ['input', 'tap']);
  });
}

test('a previous failed search supplies context without forcing a new submission', async () => {
  const prior = { user: request, assistant: '搜索框仍为猫咪。', reason: 'SEARCH_NOT_SUBMITTED' };
  const d = phone();
  const retry = await conversation(d, (obs, _tools, messages) => {
    const context = JSON.parse(messages.find(m => m.role === 'user').content);
    assert.deepEqual(context.dialogue, [prior, { user: '继续' }]);
    return ['ask_user', { message: '当前搜索框仍是猫咪。请确认搜索词。' }];
  }, [prior, { user: '继续' }]);
  assert.equal(retry.result.replyRequested, true);
  assert.equal(retry.result.modelCalls, 1);
  assert.deepEqual(d.actions, []);
  const other = await conversation(phone(), finish, [prior, { user: '只确认前台应用' }]);
  assert.equal(other.result.status, 'succeeded');
});

test('a continued search can finish with evidence after a plain-text model reply', async () => {
  const d = phone();
  let textSent = false;
  const { result, records } = await conversation(d, obs => {
    if (!d.actions.length) return submit();
    if (!textSent) { textSent = true; return '搜索已完成。'; }
    return search(obs);
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 3);
  assert.match(result.answer, /左上角的橘猫打哈欠/);
  assert.deepEqual(records.map(step => step.action), ['verifiedSearch', 'check']);
  assert.deepEqual(d.actions, ['input', 'tap']);
});
