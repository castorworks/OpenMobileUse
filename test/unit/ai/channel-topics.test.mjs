import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import sharp from 'sharp';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { visualView } from '../../../dist/perception/capture.js';
import { imageTarget } from '../../../dist/perception/image/matching.js';

const query = '城市风景';
const request = '使用微信，搜索微信视频号的' + query + '内容，获取前五条视频的主题';
const channelFirst = '使用微信，用视频号搜索codex，获取前五条视频的主题信息';
const topics = ['江边落日', '山城夜景', '湖畔晨雾', '公园花展', '旧街建筑'];
const results = '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI';
const windows = ['.ui.LauncherUI', '.plugin.fts.ui.FTSMainUI', results, results, results];
const word = (x, y, i) => `<g transform="translate(${x} ${y})">
  <rect x="-38" y="-18" width="76" height="36" fill="rgb(${32 + i * 16},32,32)"/>
  ${i === 3 ? '<path fill="white" d="M-31 -14h20v28h-20z M12 -14h20v12H12z"/>' : ''}
</g>`;
const bar = selected => word(373, 177, 3) + word(300, 326, 4) + `
  <path transform="translate(807 326)" stroke="rgb(112,32,32)" stroke-width="7" fill="none"
    d="M-36 -15h72M-36 15h72M-20 -15v30 M0 -15v30 M28 -15l-12 30"/>
  <rect x="${selected ? 737 : 230}" y="381" width="140" height="6"/>`;
function frame(content) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2240">
    <rect width="100%" height="100%" fill="white"/>${content}</svg>`)).removeAlpha().png().toBuffer();
}

// Each cover has its own shade. A small block at a different horizontal
// offset identifies the caption, even if the cover changes during playback.
function grid(ids, top) {
  const cards = ids.map((id, i) => `<g transform="translate(${i % 2 ? 276 : 11} ${top + Math.floor(i / 2) * 471})">
    <rect width="252" height="458" fill="white"/>
    <rect width="252" height="338" fill="rgb(${id * 20},80,80)"/>
    <rect x="${24 * id}" y="351" width="16" height="10"/></g>`);
  return frame(bar(true) + `<g transform="scale(2)"><rect y="${top - 10}" width="540" height="1120"
    fill="#eee"/>${cards.join('')}</g>`);
}

const pages = await Promise.all([
  frame(word(135, 2205, 0) + word(675, 2205, 1) + `<g fill="none" stroke="black" stroke-width="4">
    <circle cx="892" cy="163" r="19"/><path d="M906 177l11 11"/></g>`),
  frame(word(139, 371, 2) + word(271, 459, 3) +
    '<circle cx="64" cy="459" r="17" stroke="#aaa" stroke-width="2" fill="none"/>'),
  frame(bar(false)), grid([1, 2, 3, 4], 250), grid([3, 4, 5, 6], 204),
]);

const line = (text, x, y) => ({ text, confidence: .97, x, y });
const heading = [line(query, .35, .08), line('全部', .28, .15), line('视频', .75, .15)];
const captions = from => topics.slice(from, from + 4).map((topic, i) =>
  line(topic, i % 2 ? .7 : .25, i < 2 ? .55 : .88));
const labels = [
  [line('微信', .15, .95), line('发现', .65, .95), line('搜索', .83, .075)],
  [line('最近在搜', .13, .17), line(query, .25, .205)],
  heading, [...heading, ...captions(0)], [...heading, ...captions(2)],
];

async function run(choose, {
  start = 0, blocked, anchors = [], message = request, resume, images = true, lines,
} = {}) {
  const actions = [], records = [], calls = [], checkpoints = [];
  let page = start;
  const device = {
    async snapshot() {
      const window = page === -1 ? '.plugin.finder.ui.FinderHomeAffinityUI' : windows[page];
      return visualView({ app: 'com.tencent.mm', windowIdentity: 'window-' + page, window,
        controls: [], width: 1080, height: 2240, rotation: 0, visualEditorInactive: true },
        'frame-' + page, pages[page] ?? pages[3]);
    },
    async perform(step) { actions.push(step.kind); page++; },
    async back() { actions.push('back'); page = 0; },
    screenshot: assert.fail,
  };
  const recognize = async (_png, { width, height }) => {
    assert.deepEqual([width, height], [1080, 2240], 'no separate app-specific OCR checks');
    if (page === blocked) return [line('请完成安全验证', .5, .5)];
    return lines ?? labels[page] ?? [line('正在播放', .5, .5)];
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const names = tools.map(t => t.function.name);
    if (names.includes('replan_goal')) {
      calls.push('replan_goal');
      const args = { observationId: obs.observationId, decision: 'stop' };
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'repair',
        function: { name: 'replan_goal', arguments: JSON.stringify(args) } }] };
    }
    if (names.includes('verify_goal')) {
      calls.push('verify_goal');
      const args = { observationId: obs.observationId, delivery: 'included', state: 'unverified', expected: 5, missing: '缺少其他页面的证据' };
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'audit',
        function: { name: 'verify_goal', arguments: JSON.stringify(args) } }] };
    }
    assert.equal(obs.videoSearch, undefined);
    assert.equal(obs.taskProgress, undefined);
    assert.ok(!names.includes('report_topics'));
    assert.doesNotMatch(messages[0].content, /微信|视频号|放大镜/);
    assert.equal(JSON.parse(messages[1].content).dialogue.at(-1).user, message);
    const ref = label => obs.screenText.find(item => item.text === label && !item.source).ref;
    const [name, args] = choose({ obs, names, ref, page, actions, index: calls.length });
    calls.push(name);
    assert.ok(names.includes(name), name);
    return { role: 'assistant', content: null, tool_calls: [
      { id: 'call-' + calls.length, type: 'function', function: {
        name, arguments: chatArguments(name, obs.observationId, args),
      } },
    ] };
  };
  const dialogue = resume ? [{ user: message, reason: 'STALE_OBSERVATION' }, { user: '继续' }] : [{ user: message }];
  const result = await runConversation(device, 'android:test', 'android', dialogue, decide,
    AbortSignal.timeout(12000), async step => records.push(step), () => {}, () => true, undefined, images,
    undefined, recognize, undefined, {
      previous: resume && { request: message, notes: [], lastAction: 'tap_visual', review: false, ...resume },
      save(state) { checkpoints.push(state); }, navigationAnchors() { return anchors; },
    });
  return { result, actions, records, calls, checkpoints };
}

test('a cross-screen answer backed only by a swipe note cannot pass review', async () => {
  const answer = '五条主题是' + topics.join('、') + '。';
  const note = topics.slice(0, 4).join('、');
  const { result, calls, actions, records } = await run(({ page, ref, actions, index, obs }) => {
    assert.equal(page, index);
    assert.equal(actions.length, index, 'no action may precede its decision');
    if (page < 3) return ['tap', { target: ref(['搜索', query, '视频'][page]) }];
    if (page === 3) return ['swipe', { direction: 'up', note }];
    assert.deepEqual(obs.savedNotes, [note]);
    return ['finish', { message: answer, evidence: ref(topics[4]) }];
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'GOAL_UNVERIFIED');
  assert.deepEqual(calls, ['tap', 'tap', 'tap', 'swipe', 'finish', 'verify_goal', 'replan_goal']);
  assert.equal(result.modelCalls, calls.length);
  assert.deepEqual(actions, calls.slice(0, -3));
  assert.deepEqual(records.map(s => s.action),
    ['tapScreenText', 'tapScreenText', 'tapScreenText', 'swipe', 'checkScreenText']);
});

test('ordinary visual search answers on the first result screen without tapping another category', async () => {
  const answer = '可见结果包括 DeepSeek 使用教程和应用介绍。';
  const lines = [line('DeepSeek', .35, .08), line('全部', .28, .15), line('账号', .4, .15),
    line('DeepSeek 使用教程', .24, .55), line('DeepSeek 应用介绍', .72, .55)];
  const { result, actions, records, calls } = await run(({ obs, index }) => {
    assert.equal(index, 0);
    assert.deepEqual(obs.screenText.map(t => t.text), lines.map(l => l.text));
    return ['finish_visual', { message: answer, x: 373 / 1080, y: 177 / 2240 }];
  }, { start: 3, message: '打开微信，搜索 DeepSeek，把结果反馈给我', lines });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.answer, answer);
  assert.deepEqual(calls, ['finish_visual']);
  assert.deepEqual(actions, []);
  assert.deepEqual(records.map(s => s.action), ['checkImage']);
});

test('matching historical anchors are hints, never permission to tap before the model decides', async () => {
  const anchor = await imageTarget(pages[0], { x: 895 / 1080, y: 166 / 2240 });
  const { result, actions, calls, records } = await run(({ actions }) => {
    assert.deepEqual(actions, []);
    return ['ask_user', { message: '需要限定哪段时间的内容？' }];
  }, { anchors: [{ label: '搜索', anchor }] });
  assert.equal(result.replyRequested, true, result.reason);
  assert.deepEqual(calls, ['ask_user']);
  assert.deepEqual([actions, records], [[], []]);
});

test('a resumed feed does not trigger an automatic Back or a new search', async () => {
  const { result, actions, records, calls } = await run(({ obs, actions }) => {
    assert.deepEqual(actions, []);
    assert.equal(obs.resumed.lastAction, 'tap_visual');
    assert.deepEqual(obs.savedNotes, ['已读第一条']);
    return ['ask_user', { message: '请确认当前视频是否属于目标结果。' }];
  }, { start: -1, message: channelFirst, resume: { notes: ['已读第一条'] } });
  assert.equal(result.replyRequested, true, result.reason);
  assert.deepEqual(calls, ['ask_user']);
  assert.deepEqual([actions, records], [[], []]);
  const pending = await run(assert.fail, { start: -1, resume: { review: true } });
  assert.equal(pending.result.reason, 'RESUME_REVIEW_REQUIRED');
  assert.deepEqual([pending.actions, pending.records, pending.calls], [[], [], []]);
});

test('a resumed result cannot use legacy notes as verified evidence', async () => {
  const answer = topics.join('；');
  const { result, actions, records, calls } = await run(({ obs, ref }) => {
    assert.deepEqual(obs.savedNotes, topics.slice(0, 2));
    return ['finish', { message: answer, evidence: ref(topics[4]) }];
  }, {
    start: 4, images: false,
    resume: { notes: topics.slice(0, 2), goals: { completed: [], remaining: ['搜索「旧词」'], readings: [] } },
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'GOAL_UNVERIFIED');
  assert.deepEqual(calls, ['finish', 'verify_goal', 'replan_goal']);
  assert.deepEqual(actions, []);
  assert.deepEqual(records.map(s => s.action), ['checkScreenText']);
});

test('an OCR verification prompt blocks both initial and subsequent decisions', async () => {
  for (const blocked of [0, 1]) {
    const { result, actions, records, calls } = await run(({ ref }) =>
      ['tap', { target: ref('搜索') }], { blocked });
    assert.equal(result.status, 'needs_review');
    assert.equal(result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
    assert.deepEqual(calls, blocked ? ['tap'] : []);
    assert.deepEqual(actions, calls);
    assert.deepEqual(records.map(s => s.action), blocked ? ['tapScreenText'] : []);
  }
});
