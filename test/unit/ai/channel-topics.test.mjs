import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { topicCount } from '../../../dist/ai/conversation/channel-topics.js';
import { visualView } from '../../../dist/perception/capture.js';
import { imageTarget } from '../../../dist/perception/image/matching.js';

const query = '城市风景';
const request = '使用微信，搜索微信视频号的' + query + '内容，获取前五条视频的主题';
const channelFirst = '使用微信，用视频号搜索codex，获取前五条视频的主题信息';
test('the short visual route excludes extra instructions, unrelated terms and unsupported counts', () => {
  assert.equal(topicCount(request, query), 5);
  assert.equal(topicCount(request.replace('五', '3'), query), 3);
  for (const other of [request + '并转发', '不要' + request, request.replace('五', '七'),
    request.replace('主题', '作者'), request.replace(query, '别的关键词')])
    assert.equal(topicCount(other, query), undefined);
});

test('the channel-first route requires the complete search and topic request', () => {
  assert.equal(topicCount(channelFirst, 'codex'), 5);
  assert.equal(topicCount('在微信视频号里搜索 codex，整理前3条主题', 'codex'), 3);
  assert.equal(topicCount('使用微信，用视频号搜索优质内容，列出前五条主题', '优质内容'), 5);
  for (const message of [
    '不要' + channelFirst, channelFirst + '并转发', channelFirst.replace('codex', 'codex并打开相册'),
    channelFirst.replace('用视频号', '用其他应用'), channelFirst.replace('五', '七'),
    channelFirst.replace('主题信息', '主题和作者'), channelFirst.replace('codex', 'codex教程'),
  ]) assert.equal(topicCount(message, 'codex'), undefined, message);
});

const topics = ['江边落日', '山城夜景', '湖畔晨雾', '公园花展', '旧街建筑'];
const results = '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI';
const windows = ['.ui.LauncherUI', '.plugin.fts.ui.FTSMainUI', results, results, results];
const words = ['微信', '发现', '最近在搜', query, '全部', '视频'];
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

async function run({ start = 0, wrongQuery, blocked, lastPage, anchors = [], message = request,
  resume, feedChange, stayInFeed, backError, blockedAfterRead } = {}) {
  const actions = [], records = [], calls = [], events = [], lookups = [], checkpoints = [];
  let page = start, frames = 0, scans = 0;
  const device = {
    async snapshot() {
      if (page === -2) return {
        app: 'com.huawei.android.launcher', window: '.Launcher', width: 1080, height: 2240, rotation: 0,
        controls: [{ labels: ['微信'], id: 'wechat', role: 'android.widget.TextView', enabled: true,
          bounds: { x: 100, y: 100, width: 90, height: 100 } }],
      };
      if (page === -1) return visualView({
        app: 'com.tencent.mm', window: '.plugin.finder.ui.FinderHomeAffinityUI', windowIdentity: 'feed',
        width: 1080, height: 2240, rotation: 0, controls: [], visualEditorInactive: true,
        ...(frames >= 2 ? feedChange : {}),
      }, 'playing-' + ++frames, pages[frames % 2]);
      return visualView({ app: 'com.tencent.mm', windowIdentity: 'window-' + page, window: windows[page],
        controls: [], width: 1080, height: 2240, rotation: 0 }, 'frame-' + page,
      page === 4 && lastPage ? lastPage : pages[page]);
    },
    async perform(step) { actions.push(step); page = page === -2 ? 0 : page + 1; },
    async back() {
      actions.push({ kind: 'back' });
      if (backError) throw Error(backError);
      if (!stayInFeed) page = 0;
    },
    screenshot: assert.fail,
  };
  const recognize = async (png, { width, height }) => {
    const x = width === 900 ? .2 : .5;
    let text;
    if (height > 200) text = blocked || (blockedAfterRead && ++scans > 2) ? '请完成安全验证' : '微信';
    else {
      const pixel = await sharp(png).extract({ left: Math.floor(x * width), top: Math.floor(height / 2),
        width: 1, height: 1 }).raw().toBuffer();
      text = words[(pixel[0] - 32) / 16];
      if (text === query) text = wrongQuery ? query + '其他' : message === channelFirst ? 'codex' : query;
    }
    return text ? [{ text, confidence: .97, x, y: .5 }] : [];
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    calls.push({ messages, tools: tools.map(t => t.function.name) });
    if (page === -2) {
      const obs = JSON.parse(messages.at(-1).content);
      assert.deepEqual(obs.videoSearch, { query: 'codex', verified: false });
      return { role: 'assistant', content: null, tool_calls: [
        { id: 'launcher', type: 'function', function: { name: 'tap',
          arguments: JSON.stringify({ observationId: obs.observationId, target: obs.controls[0].ref }) } },
      ] };
    }
    // The general planner must not be given a synthetic authorization to tap.
    if (!calls.at(-1).tools.includes('report_topics')) throw Error('MODEL_REFUSED');
    const args = { observationId: 'cards', ...Object.fromEntries(topics.map((topic, i) => ['topic' + (i + 1), topic])) };
    return { role: 'assistant', content: null, tool_calls: [
      { id: 'summary', type: 'function', function: { name: 'report_topics', arguments: JSON.stringify(args) } },
    ] };
  };
  const dialogue = resume ? [{ user: message, reason: 'STALE_OBSERVATION' }, { user: '继续' }] : [{ user: message }];
  const result = await runConversation(device, 'android:test', 'android', dialogue, decide,
    AbortSignal.timeout(12000), async step => records.push(step), (name, status) => events.push({ name, status }),
    () => true, undefined, true, undefined, recognize, undefined, {
      previous: resume && { request: message, notes: [], lastAction: 'tap_visual', review: false, ...resume },
      save(state) { checkpoints.push(state); }, navigationAnchors() { lookups.push(page); return anchors; },
    });
  return { result, actions, records, calls, events, lookups, checkpoints };
}

test('five WeChat topics use verified navigation, a single swipe and one ordered image request', async () => {
  const anchors = await Promise.all([['搜索', 895, 166], [query, 271, 459], ['视频', 807, 326]].map(
    async ([label, x, y], i) => ({ label, anchor: await imageTarget(pages[i], { x: x / 1080, y: y / 2240 }) }),
  ));
  const { result, actions, records, calls, events, lookups } = await run({ anchors });
  assert.equal(result.status, 'succeeded', JSON.stringify({ reason: result.reason, actions, events }));
  assert.equal(result.answer, topics.map((topic, i) => (i + 1) + '. ' + topic).join('\n'));
  assert.equal(result.modelCalls, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(actions.map(step => step.kind), ['tap', 'tap', 'tap', 'swipe']);
  assert.ok(actions[3].from.y > actions[3].to.y);
  assert.deepEqual(lookups, [0, 2]);
  assert.deepEqual(events.filter(e => e.name.includes('复用')).map(e => e.name),
    ['复用已验证的导航，点击搜索', '复用已验证的导航，点击微信搜索视频分类']);
  assert.deepEqual(records.map(s => s.action), ['tapImage', 'tapImage', 'tapImage', 'swipe', 'checkImage']);
  assert.equal(records[1].label, '最近在搜匹配项');
  assert.ok(!JSON.stringify(records).includes(query));
  const images = calls[0].messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
  assert.equal(images.length, 1);
  const sheet = Buffer.from(images[0].image_url.url.split(',')[1], 'base64');
  const { data, info } = await sharp(sheet).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [540, 1410]);
  const shades = [50, 520, 990].flatMap(y => [70, 330].map(x => data[(info.width * y + x) * info.channels]));
  assert.ok([20, 40, 60, 80, 100, 238].every((v, i) => Math.abs(shades[i] - v) < 4), JSON.stringify(shades));
});

test('a channel-first request from the Android launcher enters verified WeChat global search', async () => {
  const { result, records } = await run({ start: -2, message: channelFirst });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(records[0].reading.label, '微信');
  assert.deepEqual(records.slice(1, 4).map(s => s.label), ['搜索', '最近在搜匹配项', '微信搜索视频分类']);
});

test('continuing a stale Channels search leaves the moving feed once and rechecks the global search button', async () => {
  const { result, records, actions, calls, checkpoints } = await run({ start: -1, message: channelFirst, resume: {} });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(actions.map(s => s.kind), ['back', 'tap', 'tap', 'tap', 'swipe']);
  assert.equal(records[0].action, 'back');
  assert.equal(records[0].inApp, 'com.tencent.mm');
  assert.equal(records[1].label, '搜索');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].tools.includes('report_topics'));
  assert.deepEqual(checkpoints.slice(0, 3).map(s => s.review), [false, true, false]);
});

test('leaving Channels refuses a new window, changed display, editor, verification or unsafe resumption', async () => {
  for (const change of [
    { windowIdentity: 'other' }, { window: '.plugin.finder.ui.FinderPostUI' }, { app: 'another' },
    { width: 1081 }, { rotation: 90 }, { visualStatusBarHeight: 90 },
    { visualEditorInactive: false }, { visualEditorInactive: undefined },
  ]) {
    const r = await run({ start: -1, feedChange: change });
    assert.equal(r.result.reason, 'STALE_OBSERVATION');
    assert.deepEqual([r.actions, r.records, r.calls], [[], [], []]);
  }
  for (const [options, reason] of [
    [{ blocked: true }, 'SENSITIVE_OR_BLOCKED_SCREEN'], [{ blockedAfterRead: true }, 'SENSITIVE_OR_BLOCKED_SCREEN'],
    [{ resume: { review: true } }, 'RESUME_REVIEW_REQUIRED'],
    [{ resume: { notes: ['已读第一条'] } }, 'STALE_OBSERVATION'],
    [{ resume: { goals: { completed: ['搜索「' + query + '」'], remaining: [], readings: [null] } } }, 'STALE_OBSERVATION'],
    [{ message: '不要操作手机，只查看视频号' }, 'STALE_OBSERVATION'],
  ]) {
    const r = await run({ start: -1, ...options });
    assert.equal(r.result.reason, reason);
    assert.deepEqual([r.actions, r.records, r.calls], [[], [], []]);
  }
});

test('a persistent video or lost Back receipt never triggers another automatic Back', async () => {
  const stayed = await run({ start: -1, stayInFeed: true });
  assert.equal(stayed.result.reason, 'STALE_OBSERVATION');
  assert.match(stayed.result.answer, /暂停/);
  assert.doesNotMatch(stayed.result.answer, /解锁/);
  assert.deepEqual(stayed.actions, [{ kind: 'back' }]);
  const lost = await run({ start: -1, backError: 'ACTION_OUTCOME_UNKNOWN' });
  assert.equal(lost.result.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.deepEqual(lost.actions, [{ kind: 'back' }]);
  assert.deepEqual(lost.records, []);
  assert.equal(lost.checkpoints.at(-1).review, true);
});

test('a mismatched recent query leaves the device untouched and returns to ordinary chat', async () => {
  const { result, actions, records, calls } = await run({ start: 1, wrongQuery: true });
  assert.deepEqual(actions, []);
  assert.deepEqual(records, []);
  assert.equal(result.reason, 'MODEL_REFUSED');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].tools.includes('report_topics'));
});

test('a verification dialog detected outside the navigation crop blocks every action and model call', async () => {
  const { result, actions, records, calls } = await run({ blocked: true });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.deepEqual([actions, records, calls], [[], [], []]);
});

test('a broken overlap after scrolling cannot produce a summary or a second swipe', async () => {
  const { result, actions, calls } = await run({ lastPage: await grid([4, 3, 5, 6], 204) });
  assert.equal(result.reason, 'FINDINGS_INCOMPLETE');
  assert.deepEqual(actions.map(step => step.kind), ['tap', 'tap', 'tap', 'swipe']);
  assert.deepEqual(calls, []);
});
