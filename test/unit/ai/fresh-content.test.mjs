import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesTitlePrefix, requestedTitlePrefix, subjectKind } from '../../../dist/ai/conversation/fresh-content.js';

test('a single title request cannot admit unrelated alternatives as saved candidates', () => {
  const request = '找到以“今日展讯”开头的长视频标题，用 save_finding 保存这一条。';
  const prefix = requestedTitlePrefix(request);
  assert.equal(prefix, '今日展讯');
  assert.equal(matchesTitlePrefix('今日 展讯 春季特展', prefix), true);
  assert.equal(matchesTitlePrefix('展馆简介 今日展讯', prefix), false);
  assert.equal(requestedTitlePrefix(request.replace('保存这一条', '分别保存两条')), undefined);
  assert.equal(requestedTitlePrefix(request.replace('以', '不以')), undefined);
});
import { conversationContext } from '../../../dist/ai/conversation/context.js';
import { EvidenceNotes } from '../../../dist/ai/conversation/evidence-notes.js';
import { verifyGoal } from '../../../dist/ai/conversation/task-verifier.js';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';

const app = 'example.posts';
const request = '先用 save_finding 保存首屏账号简介原文，再向上滑动一次，保存新出现的一条公开动态的作者名或正文开头。按顺序交付两项。';
const intro = '博物馆官方账号';
const opening = '新展预告，欢迎参观';
const row = (ref, id, label, y) => ({ ref, id, label, y, x: .5, role: 'TextView', enabled: true });

test('compact and wide screens only recommend visible fresh native content or dedicated authors', () => {
  const controls = [
    ...Array.from({ length: 125 }, (_, i) => row('old' + i, 'name', '历史结果' + i, .1)),
    row('n1', 'header', '昨天 17:00 博物馆', .4), row('n2', 'likes', '100人点赞', .5),
    row('n3', 'title', '春日', .6), row('n4', 'post_text', opening, .3),
    row('n5', 'author_name', '小编', .2), row('n6', 'post_text', '首屏已显示的正文', .1),
  ];
  const screen = { observationId: 't1', controls, screenText: [{ ref: 'v1', text: '昨天 17:00 博物馆', x: .4, y: .4 }],
    lastScroll: { newLabels: 8 }, freshNativeRefs: ['n1', 'n2', 'n3', 'n4', 'n5'] };
  for (const bytes of [5000, 3000000]) {
    const result = conversationContext(screen, { dialogue: [{ user: request }], savedNotes: [] }, [], [], bytes);
    const visible = JSON.parse(result.messages.at(-1).content);
    assert.deepEqual(visible.freshContentRefs, ['n4', 'n3']);
    assert.deepEqual(visible.freshAuthorRefs, ['n5']);
    assert.equal(visible.freshNativeRefs, undefined);
    for (const ref of [...visible.freshContentRefs, ...visible.freshAuthorRefs])
      assert.ok(visible.controls.some(c => c.ref === ref));
    const history = result.historyInput({ target: 'n3' });
    assert.deepEqual(history.freshContentRefs, ['n3']);
    assert.deepEqual(history.freshAuthorRefs, []);
  }
});

test('the rechecked native field supplies the subject role without expanding API evidence', () => {
  const notes = new EvidenceNotes();
  for (const [id, text, expected] of [['author_name', '小明', 'author'], ['post_text', opening, 'body'],
    ['title', '春日', 'title'], ['time', '昨天 17:00 小明', 'metadata']]) {
    const node = { id, labels: [text], role: 'TextView', enabled: true, editable: false, secret: false,
      bounds: { x: 10, y: 20, width: 100, height: 30 } };
    const view = { app, window: '.Feed', controls: [node], width: 200, height: 400, rotation: 0 };
    const targets = new Map([['n1', { node, selector: { id } }]]);
    const reading = notes.read('android:fixture', view, structuredClone(view), ['n1'], targets, new Map());
    assert.equal(reading.subjectKind, expected);
    notes.save(reading, undefined, 1);
    assert.equal(notes.evidence.at(-1).subjectKind, undefined);
  }
});

function check({ value = opening, answer = '1. ' + intro + '\n2. 新展预告', source = 'native', kind = 'body',
  afterAction = 1, newlyVisible = ['f2'], cited = ['f1', 'f2'], message = request, outOfApp = false,
  noNativeTree = false, empty = false, expected = 0 } = {}) {
  const evidence = empty ? [] : [
    { id: 'f1', app, afterAction: 0, fields: [{ source: noNativeTree ? 'ocr' : 'native', value: intro }] },
    { id: 'f2', app: outOfApp ? 'other' : app, afterAction, fields: [{ source, value }] },
  ];
  const trace = { total: 1, counts: { swipe: 1 }, subjectKinds: { f1: 'body', f2: kind },
    recent: [{ index: 1, action: 'swipe', outcome: 'dispatched', app,
      scroll: noNativeTree ? undefined : { newLabels: 28, newlyVisible, finger: 'up' } }] };
  const loop = { reviewBytes: 128000, assess: async () => ({ state: 'complete', delivery: 'included', expected, cited }) };
  return verifyGoal(loop, { request: message, answer, trace, evidence, current: { app, source: 'foreground' },
    observationId: 't5' }, 'complete');
}

test('the total number of delivered readings can include one from before a swipe', async () => {
  for (const message of ['先保存卡片名，然后向上滑一次，保存一条新出现的正文开头。',
    '用 save_finding 保存一项，然后 swipe up，在新出现的结果保存另一条标题开头。']) {
    const opts = { message, expected: 2 };
    assert.equal((await check(opts)).state, 'complete');
    assert.equal((await check({ ...opts, cited: ['f2'] })).state, 'partial');
    assert.equal((await check({ ...opts, expected: 3 })).state, 'partial');
  }
});

test('a dictionary field can precede a new OCR heading with a shared prefix, but cannot replace it', async () => {
  const request = '在微信公开搜索结果中，先从词典卡片用 save_finding 保存英文复数形式的原文。然后仅向上滑一次列表，再保存滑动后新出现的一个栏目标题或一条公开结果的标题开头。禁止点按。用 finish 按顺序返回这两条已核实文字。';
  const evidence = ['变形 复数 pandas', 'panda - 商品 更 多'].map((value, afterAction) => ({
    id: 'f' + (afterAction + 1), app, afterAction, fields: [{ source: 'ocr', value }],
  }));
  const trace = { total: 1, counts: { swipe: 1 }, savedBy: { f1: 'save_finding', f2: 'save_finding' },
    recent: [{ index: 1, action: 'swipe', outcome: 'dispatched', app }] };
  const loop = { reviewBytes: 128000, assess: async () => ({
    state: 'complete', delivery: 'included', expected: 2, cited: ['f1', 'f2'],
  }) };
  const verify = answer => verifyGoal(loop, { request, answer, trace, evidence, current: { app, source: 'ocr' },
    observationId: 't5' }, 'review');
  for (const answer of ['pandas\npanda - 商品', 'pandas\npanda - 商品 更多', 'pandas\npanda\npanda - 商品'])
    assert.equal((await verify(answer)).state, 'complete', answer);
  for (const answer of ['pandas', 'pandas\npanda', 'pandas\npandas', 'pandas\npanda - 其他',
    'panda - 商品\npandas', 'panda - 商品 更多', 'panda\npanda - 商品 更多'])
    assert.equal((await verify(answer)).state, 'partial', answer);
});

test('a verified post opening remains a quotation when its later text contains numbers or a timestamp', async () => {
  const request = '当前微博搜索“故宫博物院”的综合结果。先用 save_finding 保存首屏官方账号的简介原文，再向上滑动一次浏览更多结果，用 save_finding 保存滑动后新出现的一条公开微博的作者名或正文开头。只读屏、保存和一次滑动，不要点按，也不需要测量距离。按先后顺序交付两项内容，第二项只需作者名或开头短语，不要复述整篇微博。';
  const intro = '故宫博物院官方微博';
  const post = '挑个红色茶器应个节。\n新年前必订购的小喜宅的插图台历，以及故宫博物院的台历到了…';
  const loop = { reviewBytes: 128000, assess: async () => ({
    state: 'complete', delivery: 'included', expected: 2, cited: ['f1', 'f4'],
  }) };
  async function audit(answer, text = post) {
    const evidence = [intro, '故宫博物院', '粉丝：1029.3万', text].map((value, i) => ({
      id: 'f' + (i + 1), app, afterAction: i === 3 ? 1 : 0, fields: [{ source: 'native', value }],
    }));
    const trace = {
      total: 1, counts: { swipe: 1 },
      savedBy: Object.fromEntries(evidence.map(e => [e.id, 'save_finding'])),
      subjectKinds: Object.fromEntries(evidence.map(e => [e.id, subjectKind(e.fields[0].value, 'masked', 'TextView')])),
      recent: [{ index: 1, action: 'swipe', outcome: 'dispatched', app,
        scroll: { finger: 'up', newLabels: 8, newlyVisible: ['f4'] } }],
    };
    return verifyGoal(loop, { request, answer, trace, evidence, current: { app, source: 'native' },
      observationId: 't5' }, 'review');
  }
  for (const answer of [
    intro + ' / 挑个红色茶器应个节。', '①「' + intro + '」\n②“挑个红色茶器应个节”',
    '1. 故宫博物院 官方微博\n2. 正文开头：挑个 红色 茶器应个节…', intro + '\n挑个红色茶器',
  ]) assert.equal((await audit(answer)).state, 'complete', answer);
  for (const suffix of ['\n2026年12月27日 18:20', '\n3分钟前  转发 18  赞 99', '\n阅读 10000'])
    assert.equal((await audit(intro + ' / 挑个红色茶器应个节。', post + suffix)).state, 'complete', suffix);
  for (const answer of [intro + ' / 作者：挑个红色茶器应个节。', intro + ' / **作者**：挑个红色茶器', intro + ' / 作者：故宫博物院',
    '挑个红色茶器应个节。 / ' + intro, '故宫博物院 / 挑个红色茶器应个节。'])
    assert.equal((await audit(answer)).state, 'partial', answer);
  assert.equal(subjectKind('I= 昨天 17:00 故宫 博物 院 .…'), 'metadata');
  assert.equal(subjectKind('粉丝：1029.3万'), 'metadata');
});

test('Android TextView suffixes preserve article and author roles without promoting counters', async () => {
  const value = '故宫冬至魅力光影#打卡美丽的中国超话';
  const kind = subjectKind(value, 'com.sina.weibo:id/contentTextView', 'android.view.View');
  assert.equal(kind, 'body');
  assert.equal((await check({ value, kind, answer: intro + '\n故宫冬至魅力光影', expected: 2 })).state, 'complete');
  assert.equal(subjectKind('山川', 'app:id/authorTextView'), 'author');
  assert.equal(subjectKind('立冬', 'app:id/titleTextView'), 'title');
  for (const [text, id] of [['1024 views', 'textView'], ['昨日播放', 'viewCountTextView'],
    ['累计浏览', 'post_views'], ['热度变化', 'view_count'], ['今天 12:34 作者名', 'timeTextView']])
    assert.equal(subjectKind(text, 'app:id/' + id), 'metadata');
});

test('a positive reviewer cannot replace matched scroll citations with counts or an inferred author', async () => {
  for (const options of [
    { newlyVisible: [] }, { newlyVisible: ['f1'] }, { afterAction: 0 }, { outOfApp: true },
    { answer: '1. ' + intro + '\n2. 完全不同的文字' }, { answer: '新展预告，' + intro },
    { answer: '1. ' + intro + '\n2. 作者：新展预告', kind: 'title', value: '新展预告' },
    { value: '昨天 17:00 博物馆', source: 'ocr', kind: 'metadata', noNativeTree: true, answer: intro + '\n博物馆' },
    { value: '博物馆', kind: 'author', answer: intro + '\n作者：博物馆' },
    { value: '200人点赞', kind: 'metadata', answer: intro + '\n200人点赞' },
    { message: 'Scroll and save two newly visible post openings', expected: 2 },
    { message: '滚动后保存新出现的作者名', kind: 'title', value: '春日', answer: '春日' },
    { cited: ['f1'] }, { cited: ['f2'] }, { empty: true, cited: [] },
  ]) assert.equal((await check(options)).state, 'partial', JSON.stringify(options));
});

test('new excerpts, short native titles, independent authors and checked OCR-only pages can pass', async () => {
  for (const options of [
    {}, { kind: 'title', value: '春日', answer: intro + '\n春日', message: request.replace('正文开头', '标题') },
    { kind: 'author', value: '王小明', answer: intro + '\n作者：王小明' },
    { noNativeTree: true, source: 'ocr' },
  ]) assert.equal((await check(options)).state, 'complete', JSON.stringify(options));
});

test('scroll collection keeps native text candidates after the first read and links the actual saved record', async () => {
  const node = (id, label, y) => ({ id, labels: [label], role: 'TextView', enabled: true,
    editable: false, secret: false, clickable: false, bounds: { x: 16, y, width: 150, height: 22 } });
  const before = [node('profile', intro, 60), node('account', '博物馆', 100)];
  const after = [node('header', '昨天 17:00 博物馆', 60), node('post_text', opening, 110),
    node('title', '春日', 185), node('author_name', '王小明', 220)];
  const actions = [];
  const device = {
    snapshot: async () => ({ app, window: '.Results', width: 200, height: 400, rotation: 0,
      controls: structuredClone(actions.length ? after : before) }),
    perform: async step => actions.push(step.kind), foregroundApp: async () => app,
  };
  const prompts = [];
  let review;
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    const reply = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: obs.observationId,
      type: 'function', function: { name, arguments: chatArguments(name, obs.observationId, args) } }] });
    if (tools[0].function.name === 'verify_goal') {
      review = obs;
      return reply('verify_goal', { state: 'complete', delivery: 'included', expected: 2, cited: ['f1', 'f2'] });
    }
    const ref = id => obs.controls.find(c => c.id === id).ref;
    assert.ok(!tools.some(t => t.function.name === 'save_item'));
    prompts.push(obs);
    if (prompts.length === 1) return reply('save_finding', { target: ref('profile') });
    if (prompts.length === 2) return reply('swipe', { direction: 'up' });
    if (prompts.length === 3) return reply('save_finding', { target: ref('post_text') });
    if (prompts.length === 4) return reply('finish', { evidence: ref('post_text'), message: intro + '\n新展预告' });
    return reply('stop_task', { message: 'test ended' });
  };
  const result = await runConversation(device, 'android:fixture', 'android', [{ user: request }], decide,
    AbortSignal.timeout(5000), async () => {}, () => {}, () => true, undefined, false, undefined, undefined,
    { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  for (const obs of prompts.slice(2)) {
    const lookup = ref => obs.controls.find(c => c.ref === ref).label;
    assert.deepEqual(obs.freshContentRefs.map(lookup), [opening, '春日']);
    assert.deepEqual(obs.freshAuthorRefs.map(lookup), ['王小明']);
  }
  assert.deepEqual(actions, ['swipe']);
  assert.equal(review.trace.subjectKinds.f2, 'body');
  assert.deepEqual(review.trace.recent[0].scroll.newlyVisible, ['f2']);
});
