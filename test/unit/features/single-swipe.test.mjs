import assert from 'node:assert/strict';
import test from 'node:test';
import { runConversation } from '../../helpers/intent.mjs';
import { singleSwipeRequest } from '../../../dist/features/video/single-swipe.js';

const instruction = '只上滑一次。读出上滑前后的作者或作品标题，确认是否换片。如果还是同一条就报告并停止。';
function control(id, label, y, role = 'android.widget.TextView') {
  return { id, labels: [label], role, enabled: true, secret: false, editable: false, focused: false,
    bounds: { x: 0, y, width: 160, height: 20 } };
}
const card = (title, author, time = '00:01') => ({
  app: 'example.feed', window: 'video', width: 200, height: 400, rotation: 0,
  controls: [
    ...(title ? [control('caption', title, 24)] : []), ...(author ? [control('author', author, 54)] : []),
    control('seek', time, 375, 'android.widget.SeekBar'), control('more', '详情', 75, 'android.widget.Button'),
  ],
});
const first = card('作品甲', '@作者甲'), next = card('作品乙', '@作者乙');

async function run({ replies, after = [next], before = first, request = instruction,
  lost = false, recoverLost = false, stale = false, answer = '已核对。' }) {
  let sends = 0, reads = 0, polls = 0, decisions = 0;
  const records = [], events = [], actions = [], prompts = [];
  const device = {
    async snapshot() {
      if (sends) {
        const observed = after[Math.min(polls++, after.length - 1)];
        if (observed instanceof Error) throw observed;
        return structuredClone(observed);
      }
      if (stale && ++reads === 2) return { ...before, window: 'transition' };
      return structuredClone(before);
    },
    async perform(step, _view, _node, _signal, verify) {
      actions.push(step.kind);
      if (step.kind === 'swipe') {
        sends++;
        if (lost && !(recoverLost && await verify?.())) throw Error('ACTION_OUTCOME_UNKNOWN: driver timeout');
      }
    },
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    if (tools[0].function.name === 'verify_goal') {
      const args = { observationId: obs.observationId, delivery: 'included', state: 'complete', expected: 0 };
      return { role: 'assistant', content: null, tool_calls: [{ id: 'audit', type: 'function',
        function: { name: 'verify_goal', arguments: JSON.stringify(args) } }] };
    }
    prompts.push({ obs, tools });
    const name = replies[decisions++] ?? 'finish';
    if (name === 'text') return { role: 'assistant', content: '已换到作品乙。', tool_calls: [] };
    const tool = ['down', 'left', 'right'].includes(name) ? 'swipe' : name;
    const args = name === 'swipe' ? { direction: 'up', note: '本轮发现' } : name === 'tap'
      ? { target: obs.controls.find(c => c.id === 'more').ref }
      : tool === 'swipe' ? { direction: name }
        : { completion: 'complete', evidence: obs.controls.find(c => c.id === 'caption')?.ref ?? 'foreground', message: answer };
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name: tool, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
  };
  const result = await runConversation(device, 'android:fixture', 'android', [{ user: request }], decide,
    AbortSignal.timeout(10_000), async step => { records.push(step); },
    (name, outcome) => { events.push([name, outcome]); }, () => true);
  return { result, records, events, sends, decisions, actions, prompts, polls };
}

test('the model receives both readings and decides how to answer after a single swipe', async () => {
  const answer = '前后作者和标题均不同，当前是作者乙的作品乙。';
  const r = await run({ replies: ['swipe', 'finish'], answer });
  assert.equal(r.result.status, 'succeeded');
  assert.equal(r.result.answer, answer);
  const { singleSwipe } = r.prompts[1].obs;
  assert.equal(singleSwipe.remaining, 0);
  for (const fact of ['作品甲', '作品乙', '@作者甲', '@作者乙']) assert.ok(singleSwipe.readback.includes(fact));
  assert.doesNotMatch(singleSwipe.readback, /已换片/);
  assert.equal(r.sends, 1);
  assert.equal(r.decisions, 2);
  assert.deepEqual(r.records.map(s => s.action).filter(a => a === 'swipe'), ['swipe']);
  assert.ok(r.records.some(s => s.action === 'check' && s.reading?.label === '作品乙'));
});

test('timer changes never unlock a second swipe and the same title does not override the model answer', async () => {
  const r = await run({ request: '只上滑一次，必须换到下一条视频。', replies: ['swipe', 'swipe', 'finish'],
    after: [card('作品甲', '@作者甲', '00:02')], answer: '画面仍显示作品甲，没有再次滑动。' });
  assert.equal(r.sends, 1);
  assert.equal(r.decisions, 3);
  assert.equal(r.result.status, 'succeeded');
  assert.equal(r.result.answer, '画面仍显示作品甲，没有再次滑动。');
  assert.ok(r.events.some(([, outcome]) => outcome === 'SWIPE_LIMIT_REACHED'));
  assert.match(r.prompts[1].obs.singleSwipe.readback, /作品信息相同/);
});

test('missing or incomparable fields let the model inspect the latest screen without asserting a switch', async () => {
  for (const view of [card(undefined, undefined, '00:02'), card('作品甲', undefined),
    { ...next, app: 'example.other', window: 'other' }]) {
    const answer = '无法确认换片。';
    const r = await run({ replies: ['swipe','finish'], after: [first, view], answer });
    assert.equal(r.result.status, 'succeeded', r.result.reason);
    assert.equal(r.result.answer, answer);
    assert.equal(r.prompts[1].obs.app, view.app);
    assert.doesNotMatch(r.prompts[1].obs.singleSwipe.readback, /已换片|信息相同/);
    assert.equal(r.sends, 1);
    assert.deepEqual(r.records.map(s => s.action), ['swipe', 'check']);
  }
});

test('a disconnected device after the swipe stops the turn and preserves the receipt', async () => {
  const r = await run({ replies: ['swipe', 'finish'], after: [Error('DEVICE_UNAVAILABLE')] });
  assert.equal(r.result.status, 'failed');
  assert.equal(r.result.reason, 'SWIPE_RESULT_UNCONFIRMED');
  assert.equal(r.decisions, 1);
  assert.deepEqual(r.records.map(s => s.action), ['swipe']);
});

test('transitional captions must settle before becoming a readback', async () => {
  const r = await run({ replies: ['swipe', 'finish'], after: [first, card(undefined, undefined), next, next] });
  assert.equal(r.result.status, 'succeeded');
  assert.match(r.prompts[1].obs.singleSwipe.readback, /作品乙/);
  assert.equal(r.sends, 1);
});

test('a late item still needs two matching reads after a transient swipe observation', async () => {
  const r = await run({ replies: ['swipe'], after: [first, first, next, Error('LAYOUT_UNAVAILABLE'), next, next] });
  assert.equal(r.result.status, 'succeeded');
  assert.match(r.prompts[1].obs.singleSwipe.readback, /作品乙/);
  assert.deepEqual(r.actions, ['swipe']);
  assert.equal(r.decisions, 2);
});

test('a swipe cannot use a later frame after a blocked screen', async () => {
  const r = await run({ replies: ['swipe'], after: [first, Error('SENSITIVE_OR_BLOCKED_SCREEN'), next] });
  assert.equal(r.result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.deepEqual(r.actions, ['swipe']);
  assert.deepEqual(r.records.map(step => step.action), ['swipe']);
});

test('an uncertain dispatch stops for review and a stale pre-dispatch observation can retry', async () => {
  const lost = await run({ replies: ['swipe','swipe'], lost: true });
  assert.equal(lost.sends, 1);
  assert.equal(lost.result.status, 'failed');
  assert.equal(lost.result.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.match(lost.result.answer, /当前读到.*作品乙/);
  assert.deepEqual(lost.records, []);
  const retry = await run({ replies: ['swipe','swipe','finish'], stale: true });
  assert.equal(retry.sends, 1);
  assert.equal(retry.result.status, 'succeeded');
  assert.deepEqual(retry.prompts[1].obs.savedNotes, []);
  assert.equal(retry.prompts[1].obs.singleSwipe.remaining, 1);
});

test('a lost swipe reply requires a stable observed change before the next model decision', async () => {
  const args = { replies: ['swipe', 'finish'], lost: true, recoverLost: true };
  const changed = await run(args);
  assert.equal(changed.result.status, 'succeeded');
  assert.match(changed.prompts[1].obs.singleSwipe.readback, /作品甲.*作品乙/);
  assert.doesNotMatch(changed.prompts[1].obs.singleSwipe.readback, /回执/);
  assert.equal(changed.sends, 1);

  for (const extra of [{ after: [card('作品甲', '@作者甲', '00:02')] },
    { before: card(undefined, undefined) }, { after: [{ ...next, window: 'other' }] }]) {
    const r = await run({ ...args, ...extra });
    assert.equal(r.result.reason, 'ACTION_OUTCOME_UNKNOWN');
    assert.equal(r.sends, 1);
    assert.equal(r.decisions, 1);
    assert.deepEqual(r.records, []);
  }
});

test('the limit does not force a swipe or an extra navigation step before finish', async () => {
  const r = await run({ replies: ['finish'], answer: '当前画面显示作品甲。' });
  assert.equal(r.result.status, 'succeeded', r.result.reason);
  assert.equal(r.result.answer, '当前画面显示作品甲。');
  assert.deepEqual(r.actions, []);

  const request = '只上滑一次，核对作品标题，然后点详情。';
  const more = await run({ request, replies: ['swipe', 'text', 'swipe', 'tap', 'finish'] });
  assert.equal(more.result.status, 'succeeded', more.result.reason);
  assert.equal(more.prompts[2].obs.lastBlocker.outcome, 'FINISH_EVIDENCE_REQUIRED');
  assert.deepEqual(more.prompts[2].obs.singleSwipe, more.prompts[1].obs.singleSwipe);
  assert.equal(more.prompts[2].obs.singleSwipe.remaining, 0);
  assert.ok(more.events.some(([, status]) => status === 'SWIPE_LIMIT_REACHED'));
  assert.deepEqual(more.actions, ['swipe', 'tap']);
  assert.deepEqual(more.records.filter(s => s.action !== 'check').map(s => s.action), ['swipe', 'tap']);
});

test('a spent gesture blocks every direction, preserving findings and the model’s finish', async () => {
  const r = await run({ replies: ['swipe', 'down', 'finish'] });
  const swipe = i => r.prompts[i].tools.find(t => t.function.name === 'swipe');
  assert.deepEqual(swipe(0).function.parameters.properties.direction.enum, ['up']);
  assert.equal(swipe(1), undefined);
  assert.equal(r.prompts[1].obs.singleSwipe.remaining, 0);
  assert.deepEqual(r.prompts[1].obs.savedNotes, ['本轮发现']);
  assert.equal(r.result.status, 'succeeded');
  assert.equal(swipe(2), undefined);
  assert.ok(r.events.some(([, status]) => status === 'SWIPE_LIMIT_REACHED'));
  assert.deepEqual(r.actions, ['swipe']);
});

test('only the actual single-swipe instruction allocates the limit', () => {
  for (const text of ['连续浏览三条作品', '不要只上滑一次，接着浏览', '每条视频都上滑一次',
    '搜索「只上滑一次」', '为什么只上滑一次？', '上滑一次，然后再上滑一次', '上滑一次，再上滑两次',
    '上滑一次，然后向下滑回去', '先上滑一下，往下翻两页', 'Swipe up once then swipe left']) {
    assert.equal(singleSwipeRequest(text), undefined, text);
  }
  for (const text of [instruction, '向上滑动 1 次，告诉我是否换片。',
    '「只上滑一次，告诉我有没有换片」',
    '只做一次向上滑动，核对作者和标题。',
    '在抖音只上滑一次，看看是不是换到下一个视频了；如果还是同一条就报告并停下来。',
    '请只向上滑动一次，并根据作者或标题判断是否切换到了下一条内容，若仍然是同一条请停止。',
    'Swipe up once and report whether the video changed.']) {
    assert.equal(singleSwipeRequest(text)?.direction, 'up', text);
  }
  assert.deepEqual(singleSwipeRequest('只上滑一次，然后打开评论'), singleSwipeRequest('只上滑一次'));
  assert.ok(singleSwipeRequest('只上滑一次，不要再下滑'));
  assert.equal(singleSwipeRequest('先保存标题，然后仅向上滑一次列表，读出新的内容。')?.direction, 'up');
  assert.equal(singleSwipeRequest('解释“向上滑一次列表”的意思'), undefined);
  assert.equal(singleSwipeRequest('Swipe once').anyDirection, true);
  assert.equal(singleSwipeRequest('只滑动一次').anyDirection, true);
});

test('unquoted search terms, explanations and quoted examples do not restrict model gestures', async () => {
  for (const text of [
    '搜索 上滑一次，然后告诉我内容', '在微信搜索上滑一次', '在微信搜 上滑一次', '查看上滑一次的使用说明',
    '输入上滑一次', '上滑一次是什么意思？', '左滑一次的教程', '说明：向下滑动一次。',
    'Search for swipe up once', 'Read the instructions for swipe right once.',
    'Swipe up once tutorial', 'What does swipe left once mean?', 'Explain "swipe up once"',
  ]) assert.equal(singleSwipeRequest(text), undefined, text);
  for (const [text, direction] of [
    ['搜索 上滑一次，然后向下滑一次。', 'down'],
    ['打开相册，然后请向右滑一次。', 'right'],
    ['在当前页面向左滑动一次，然后读标题。', 'left'],
    ['Open the list and please swipe up once.', 'up'],
  ]) assert.equal(singleSwipeRequest(text)?.direction, direction, text);
  const { prompts, sends } = await run({ request: '搜索 上滑一次，然后告诉我内容', replies: ['finish'] });
  assert.equal(prompts[0].obs.singleSwipe, undefined);
  const swipe = prompts[0].tools.find(tool => tool.function.name === 'swipe');
  assert.deepEqual(swipe.function.parameters.properties.direction.enum, ['up', 'down', 'left', 'right']);
  assert.equal(sends, 0);
});

test('equivalent fields are compared without deciding the user’s video task', async () => {
  for (const [before, target] of [
    [first, card('作品乙', '@作者甲')], [first, card('作品甲', '@作者乙')],
    [card(undefined, '@作者甲'), card(undefined, '@作者乙')],
  ]) {
    const r = await run({ before, after: [target], replies: ['swipe', 'finish'] });
    assert.equal(r.result.status, 'succeeded');
    assert.match(r.prompts[1].obs.singleSwipe.readback, /甲.*乙/);
    assert.doesNotMatch(r.prompts[1].obs.singleSwipe.readback, /已换片/);
    assert.equal(r.result.answer, '已核对。');
    assert.equal(r.sends, 1);
  }
});

test('missing captions cannot block the first swipe or trigger extra reads for an absent baseline', async () => {
  const before = card(undefined, undefined);
  for (const request of [instruction, '只上滑一次']) {
    const r = await run({ request, before, replies: ['swipe', 'finish'], answer: '目前显示作品乙。' });
    assert.equal(r.result.status, 'succeeded', r.result.reason);
    assert.equal(r.result.answer, '目前显示作品乙。');
    assert.equal(r.prompts[1].obs.singleSwipe.remaining, 0);
    assert.match(r.prompts[1].obs.singleSwipe.readback, /回执/);
    assert.equal(r.polls, 2); // Observation and finish validation.
    assert.deepEqual(r.actions, ['swipe']);
  }
});

test('a wrong direction does not spend the swipe and other explicit directions share the same limit', async () => {
  const r = await run({ replies: ['down','swipe','finish'] });
  assert.equal(r.sends, 1);
  assert.equal(r.decisions, 3);
  assert.equal(r.result.status, 'succeeded');
  assert.equal(r.prompts[1].obs.singleSwipe.remaining, 1);
  for (const [request, direction] of [
    ['只向左滑动一次', 'left'], ['Swipe right once', 'right'], ['往下滑 1 次', 'down'],
  ]) {
    const sample = await run({ request, before: card(), replies: [direction, direction, 'finish'] });
    const swipe = sample.prompts[0].tools.find(t => t.function.name === 'swipe');
    assert.deepEqual(swipe.function.parameters.properties.direction.enum, [direction]);
    assert.equal(sample.prompts[1].obs.singleSwipe.remaining, 0);
    assert.ok(sample.events.some(([, status]) => status === 'SWIPE_LIMIT_REACHED'));
    assert.equal(sample.sends, 1);
  }
});

test('the limit survives a later tap, while ordinary multi-item browsing can keep swiping', async () => {
  const compound = await run({ request: '只上滑一次，再点详情。', replies: ['swipe','tap','swipe','finish'] });
  assert.deepEqual(compound.actions, ['swipe','tap']);
  assert.equal(compound.result.status, 'succeeded');
  const browsing = await run({ request: '连续浏览作品并汇总', replies: ['swipe','swipe','finish'] });
  assert.equal(browsing.sends, 2);
});
