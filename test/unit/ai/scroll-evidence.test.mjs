import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { ScrollTracker, scrollStart } from '../../../dist/ai/conversation/scroll-evidence.js';
import { actionTrace, recordDispatch, requiresFullScreen, verifyGoal } from '../../../dist/ai/conversation/task-verifier.js';
import { nativeDispatcher } from '../../../dist/ai/conversation/dispatch.js';
import { swipeObservation } from '../../../dist/execution/step-model.js';
import { xmlControls } from '../../../dist/perception/layout/native.js';

const row = (text, y, x = 40) => ({
  id: 'app:id/caption', role: 'android.widget.TextView', labels: [text],
  bounds: { x, y, width: 140, height: 30 }, enabled: true, editable: false, secret: false,
});
const list = { id: 'results', role: 'androidx.recyclerview.widget.RecyclerView', labels: [],
  bounds: { x: 0, y: 50, width: 500, height: 950 } };
const page = (...rows) => ({
  app: 'example.search', window: '.Results', windowIdentity: 'window-a',
  width: 500, height: 1000, rotation: 0,
  controls: [list, row('固定搜索栏', 0), ...rows],
});
const first = page(row('露营地点甲', 590), row('露营地点乙', 810));
const second = page(row('露营地点甲', 70), row('露营地点乙', 289), row('露营地点丙', 590), row('露营地点丁', 810));
const third = page(row('露营地点丙', 90), row('露营地点丁', 310), row('露营地点戊', 590));

function sequence() {
  const trace = actionTrace(), tracker = new ScrollTracker();
  return { trace, tracker, swipe(start, end, finger = 'up') {
    const initial = scrollStart(start, finger);
    if (initial) tracker.begin(initial);
    recordDispatch(trace, 'swipe', start.app, 'dispatched');
    tracker.observe(trace, end);
    return trace.recent.at(-1).scroll;
  } };
}

test('the model cannot certify a full screen using only label changes or gesture counts', async () => {
  const { swipe, trace } = sequence();
  swipe(first, second);
  const loop = { reviewBytes: 20000, assess: async () => ({ state: 'complete', expected: 0, delivery: 'included' }) };
  const check = () => verifyGoal(loop, { trace, request: '至少滚动一屏，最多两次。', answer: '完成',
    current: { app: first.app, source: 'foreground' }, observationId: 'obs', evidence: [] }, 'complete');
  assert.equal((await check()).state, 'unverified');
  swipe(second, third);
  assert.equal((await check()).state, 'complete');
  assert.ok(requiresFullScreen('Swipe up at least one full screen.'));
  for (const request of ['不要滚动至少一屏', '无需至少滚动一屏', '找到“至少滚动一屏”', 'Scroll once.'])
    assert.ok(!requiresFullScreen(request));
});

test('native scroll uses matching rows and accumulates only continuous measured movement', () => {
  const { swipe, trace } = sequence();
  assert.deepEqual(swipe(first, second), { finger: 'up', direction: 'down', newLabels: 2, anchors: 2,
    minPx: 520, continuousMinPx: 520, viewportPx: 1000 });
  const evidence = swipe(second, third);
  assert.equal(evidence.minPx, 500);
  assert.equal(evidence.continuousMinPx, 1020);
  assert.equal(evidence.newLabels, 1);
  assert.doesNotMatch(JSON.stringify(trace), /露营|固定搜索栏|caption|window-a/);
  assert.deepEqual(actionTrace(trace, true), trace);
  const reverse = swipe(third, second, 'down');
  assert.equal(reverse.direction, 'up');
  assert.equal(reverse.continuousMinPx, 500);
});

test('a new result without overlap, duplicates, short labels and conflicting motion prove no distance', () => {
  const fresh = page(row('其他地点甲', 180), row('其他地点乙', 490));
  assert.deepEqual(sequence().swipe(first, fresh), { finger: 'up', newLabels: 2 });
  for (const end of [
    page(row('露营地点甲', 85), row('露营地点乙', 290)),
    page(row('露营地点甲', 70), row('露营地点乙', 910)),
    page(row('露营地点甲', 70), row('露营地点乙', 290), row('露营地点乙', 580)),
    page(row('露营地点甲', 70), row('露营地点乙', 290, 220)),
    { ...second, controls: second.controls.slice(1) },
  ]) assert.equal(sequence().swipe(first, end).minPx, undefined);
  for (const pair of [['1.2万', '热门'], ['重复消息', '重复消息']]) {
    const start = page(row(pair[0], 590), row(pair[1], 810));
    const end = page(row(pair[0], 70), row(pair[1], 290));
    assert.equal(sequence().swipe(start, end)?.minPx, undefined);
  }
  assert.equal(sequence().swipe(first, second, 'down').minPx, undefined);
  for (const patch of [{ window: 'other' }, { windowIdentity: 'other' }, { app: 'other' },
    { height: 990 }, { rotation: 90 }, { visualFallback: {} }, { controls: [{ secret: true }] }])
    assert.equal(sequence().swipe(first, { ...second, ...patch }), undefined);
});

test('feed descriptions on wrappers and duplicate children support freshness but cannot measure travel', () => {
  const { tracker, trace, swipe } = sequence();
  const firstLabel = 'first account', post = '新出现的正文' + '正文'.repeat(300);
  const content = { ...row(post, 300), role: 'android.view.ViewGroup' };
  const evidence = swipe(page(row(firstLabel, 500)), page(content, row(post, 300)));
  assert.deepEqual(evidence, { finger: 'up', newLabels: 1 });
  tracker.link(trace, 'f1', { source: 'native', value: firstLabel });
  tracker.link(trace, 'f2', { source: 'native', value: post.slice(0, 140) });
  tracker.link(trace, 'f3', { source: 'ocr', value: post.slice(0, 140) });
  assert.deepEqual(evidence.newlyVisible, ['f2']);
  assert.doesNotMatch(JSON.stringify(trace), /正文|account/);
  recordDispatch(trace, 'back', first.app, 'dispatched');
  tracker.link(trace, 'f4', { source: 'native', value: post.slice(0, 140) });
  assert.deepEqual(evidence.newlyVisible, ['f2']);
});

test('partially visible readings exclude freshness, but never count as new until fully visible', () => {
  const { tracker, trace, swipe } = sequence();
  const old = '原先可见的卡片', clipped = '新露出的半条', fresh = '真正的新内容';
  const receipt = swipe(page(row(old, 980)), page(row(old, 940), row(clipped, -10), row(fresh, 500)));
  for (const [id, value] of [['f1', old], ['f2', clipped], ['f3', fresh]])
    tracker.link(trace, id, { source: 'native', value });
  assert.deepEqual(receipt, { finger: 'up', newLabels: 1, newlyVisible: ['f3'] });
});

test('two adjacent scrollers cannot contribute to one screen of travel', () => {
  const split = (left, right) => ({
    ...page(), controls: [
      { ...list, id: 'private-left', bounds: { ...list.bounds, width: 250 } },
      { ...list, id: 'private-right', bounds: { ...list.bounds, x: 250, width: 250 } },
      row('左侧第一条', 600 - left), row('左侧第二条', 800 - left),
      row('右侧第一条', 600 - right, 285), row('右侧第二条', 800 - right, 285),
    ],
  });
  const { swipe, trace } = sequence();
  assert.equal(swipe(split(0, 0), split(520, 0)).continuousMinPx, 520);
  assert.equal(swipe(split(520, 0), split(520, 520)).continuousMinPx, 520);
  assert.doesNotMatch(JSON.stringify(trace), /private-|containerId/);
  assert.equal(sequence().swipe(split(0, 0), split(520, 520)).minPx, undefined);
});

test('absent, unnamed, duplicate, intersecting and nested lists preserve new text only', () => {
  const narrow = { ...list, bounds: { ...list.bounds, width: 250 } };
  for (const containers of [[], [{ ...list, id: '' }], [list, list],
    [narrow, { ...list, bounds: { ...narrow.bounds, x: 250 } }],
    [narrow, { ...list, id: 'overlay', bounds: { ...narrow.bounds, x: 220 } }],
    [list, { ...narrow, id: 'nested' }]]) {
    const replace = view => ({ ...view, controls: [...containers, ...view.controls.slice(1)] });
    assert.deepEqual(sequence().swipe(replace(first), replace(second)), { finger: 'up', newLabels: 2 });
  }
});

test('changing a list ID or secondary content between swipes breaks the lower bound', () => {
  for (const changeId of [true, false]) {
    const { swipe } = sequence();
    assert.equal(swipe(first, second).continuousMinPx, 520);
    const before = structuredClone(second), after = structuredClone(third);
    if (changeId) before.controls[0].id = after.controls[0].id = 'other';
    else before.controls[1].labels.push('全新的页面');
    assert.equal(swipe(before, after).continuousMinPx, 500);
  }
});

test('a new dispatch, changed intermediate layout or interrupted turn breaks cumulative displacement', () => {
  for (const reason of ['action', 'refresh', 'resume']) {
    const { swipe, trace, tracker } = sequence();
    swipe(first, second);
    const before = structuredClone(second);
    if (reason === 'action') recordDispatch(trace, 'tap', first.app, 'dispatched');
    if (reason === 'refresh') before.controls[2].bounds.y += 10;
    const next = reason === 'resume' ? new ScrollTracker() : tracker;
    next.begin(scrollStart(before, 'up'));
    recordDispatch(trace, 'swipe', second.app, 'dispatched');
    next.observe(trace, third);
    assert.equal(trace.recent.at(-1).scroll.continuousMinPx, 500);
    next.observe(trace, first);
    assert.equal(trace.recent.at(-1).scroll.continuousMinPx, 500);
  }
});

test('the dispatch sample survives an in-place view update and belongs only to a committed swipe', async () => {
  const current = structuredClone(first);
  let writes = 0;
  const device = { snapshot: async () => current, async perform() { writes++; current.controls = second.controls; } };
  const signal = AbortSignal.timeout(3000);
  const dispatcher = nativeDispatcher(device, 'android:test', 'android', signal, signal, async () => {}, {}, undefined, {});
  const options = { captured: { screenText: new Map() }, native: swipeObservation('android:test', first),
    page: 'page', lastDispatch: '', checkTarget() {}, beforeDispatch() {} };
  const result = await dispatcher.dispatch('swipe', { direction: 'up' }, '', first, options);
  assert.equal(result.outcome, 'dispatched');
  const { tracker, trace } = sequence();
  tracker.begin(result.scrollStart);
  recordDispatch(trace, 'swipe', first.app, result.outcome);
  tracker.observe(trace, current);
  assert.equal(trace.recent[0].scroll.minPx, 520);
  const duplicate = await dispatcher.dispatch('swipe', { direction: 'up' }, '', first,
    { ...options, lastDispatch: result.signature });
  assert.equal(duplicate.outcome, 'NO_PROGRESS');
  assert.equal(duplicate.scrollStart, undefined);
  assert.equal(writes, 1);
});

test('the reviewer distinguishes newly visible text from a minimum viewport distance', async () => {
  const { swipe, trace } = sequence();
  swipe(first, page(row('其他地点甲', 10)));
  const loop = {
    reviewBytes: 20000,
    async assess(policy, input) {
      assert.match(policy, /continuousMinPx >= viewportPx/);
      assert.match(policy, /reject author attribution.*mixed OCR timestamp line/);
      assert.match(policy, /exact pixels/);
      assert.deepEqual(input.trace.recent[0].scroll, { finger: 'up', newLabels: 1 });
      return { state: 'unverified', expected: 0, delivery: 'included' };
    },
  };
  const result = await verifyGoal(loop, { trace, request: 'Scroll at least one screen', answer: 'New text',
    current: { app: first.app, source: 'foreground' }, observationId: 'obs', evidence: [] }, 'review');
  assert.equal(result.state, 'unverified');
});

test('short native titles can identify newly visible posts, never authorize numeric displacement', () => {
  const { swipe, tracker, trace } = sequence();
  const title = (text, y) => ({ ...row(text, y), id: 'feed:id/tv_content' });
  const after = page(title('山村', 200), title('静夜', 420), title('关注', 480), title('11:20', 550),
    title('5678', 580), { ...row(' 海边 ', 620), id: 'toolbar' }, title('旧文', 780));
  const receipt = swipe(page(row('旧文', 100), row('图书', 380)), after);
  assert.deepEqual(receipt, { finger: 'up', newLabels: 2 });
  assert.ok(tracker.isNewReading(trace, after, '山村'));
  assert.equal(tracker.isNewReading(trace, { ...after, window: 'other' }, '山村'), false);
  tracker.link(trace, 'f1', { source: 'native', value: '山村' });
  tracker.link(trace, 'f2', { source: 'native', value: '旧文' });
  assert.deepEqual(receipt.newlyVisible, ['f1']);
});

test('a nested grid can verify two parallel cards but never two labels on one card', () => {
  function grid(offset, count = 2) {
    const app = 'example.search';
    const node = (role, id, box, text, children = '') =>
      '<node package="' + app + '" class="android.widget.' + role + '" resource-id="' + id +
      '" bounds="' + box + '" text="' + text + '">' + children + '</node>';
    const rows = Array.from({ length: count }, (_, i) => {
      const x = i * 250, y = 550 - offset;
      const box = '[' + x + ',' + y + '][' + (x + 240) + ',' + (y + 250) + ']';
      const text = ['城市露营指南', '山地野餐手册'][i];
      return node('FrameLayout', 'card', box, text,
        node('TextView', 'desc', box, text) + node('TextView', 'author', box, text + '作者'));
    }).join('');
    const layout = node('ListView', 'outer', '[0,0][500,1000]', '',
      node('RecyclerView', 'inner', '[0,50][500,1000]', '', rows));
    return { ...page(), layout, controls: xmlControls('android', layout, app, 500, 1000) };
  }
  const evidence = sequence().swipe(grid(0), grid(450));
  assert.equal(evidence.minPx, 450);
  assert.equal(evidence.anchors, 2);
  assert.equal(sequence().swipe(grid(0, 1), grid(450, 1)).minPx, undefined);
});

// Real PNGs with two textured thumbnail strips. There are no shared titles,
// and only a small part of each thumbnail remains after a long swipe.
async function feedImage(left, right = left, repeated = false) {
  const width = 1080, height = 2310;
  const data = Buffer.alloc(width * height, 245);
  for (const [lane, offset] of [left, right].entries()) {
    for (let y = 381; y < height; y++) {
      const world = y + offset;
      if (!(world >= 1820 && world < 1980 || world >= 3240 && world < 3400)) continue;
      let seed = (repeated ? world % 5 : world) + lane * 5000;
      for (let x = lane * 540; x < (lane + 1) * 540; x++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        data[y * width + x] = seed >>> 24;
      }
    }
  }
  return sharp(data, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

function visualSequence(focusY, initialTop = 381) {
  const { tracker, trace } = sequence();
  let screen, png, reads = 0, writes = 0;
  const feed = name => ({ ...page(), width: 1080, height: 2310, controls: [
    { ...list, id: 'nav', role: 'HorizontalScrollView', bounds: { x: 0, y: 246, width: 897, height: 132 } },
    { ...list, id: 'feed-list', bounds: { x: 0, y: writes ? 381 : initialTop,
      width: 1080, height: 2310 - (writes ? 381 : initialTop) } }, row(name, 1000),
    ...(focusY === undefined ? [] : [{ ...row('Search input', focusY), editable: true, focused: true, id: 'query' }]),
  ] });
  const signal = AbortSignal.timeout(15000);
  return {
    trace, counts: () => [reads, writes],
    async swipe(before, after, measure = true, changed = false) {
      screen = feed('标题甲' + writes);
      png = before;
      const device = {
        async screenshot() { reads++; return png; },
        async snapshot() { return screen; },
        async perform() { screen = feed('标题甲' + ++writes); png = after; },
      };
      const dispatcher = nativeDispatcher(device, 'android:mock', 'android', signal, signal, async () => {}, {},
        undefined, {}, measure);
      const result = await dispatcher.dispatch('swipe', { direction: 'up' }, '', screen, {
        captured: { screenText: new Map() }, native: swipeObservation('android:mock', screen),
        page: 'page', lastDispatch: '', checkTarget() {}, beforeDispatch() {},
      });
      assert.equal(result.outcome, 'dispatched');
      tracker.begin(result.scrollStart);
      recordDispatch(trace, 'swipe', screen.app, result.outcome);
      if (changed) device.snapshot = async () => ({ ...screen, window: '.Changed' });
      await tracker.observe(trace, screen, device, signal);
      return trace.recent.at(-1).scroll;
    },
  };
}

test('two matching thumbnail translations can prove one full screen without overlapping titles', async () => {
  const [a, b, c] = await Promise.all([0, 1250, 2570].map(offset => feedImage(offset)));
  const route = visualSequence();
  assert.equal((await route.swipe(a, b)).minPx, 1250);
  const end = await route.swipe(b, c);
  assert.equal(end.minPx, 1320);
  assert.equal(end.continuousMinPx, 2570);
  assert.equal(end.viewportPx, 2310);
  assert.deepEqual(route.counts(), [4, 2]);
  assert.doesNotMatch(JSON.stringify(route.trace), /feed-list|标题|rows|signature/);
  const normal = visualSequence();
  await normal.swipe(a, b, false);
  assert.deepEqual(normal.counts(), [0, 1]);
});

async function noisyFrame(png, secondShift = 0) {
  const { data, info: { width, height } } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
  const changed = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) {
    // A fractional vertical translation and small quantization error defeat
    // byte-for-byte comparison while preserving the thumbnail texture.
    const source = i + (i >= width * 1500 ? secondShift * width : 0);
    const a = data[source] ?? 245, b = data[source + width] ?? a;
    changed[i] = Math.max(0, Math.min(255, Math.round(a * 0.88 + b * 0.12) + i % 5 - 2));
  }
  return sharp(changed, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

test('noisy dual-column texture gives a lower bound after subpixel motion and rejects competing shifts', async () => {
  const a = await feedImage(0), b = await feedImage(1250);
  const moved = await noisyFrame(b);
  const result = await visualSequence().swipe(a, moved);
  assert.equal(result.minPx, 1248);
  assert.equal(result.anchors, 2);
  const conflicting = await noisyFrame(await feedImage(1250, 1290));
  assert.equal((await visualSequence().swipe(a, conflicting)).minPx, undefined);
  // Both bands are on screen. Only the lower band moves an additional 45px.
  const two = await noisyFrame(await feedImage(1350), 45);
  assert.equal((await visualSequence().swipe(b, two)).minPx, undefined);
  assert.equal((await visualSequence().swipe(a, await noisyFrame(await feedImage(2570)))).minPx, undefined);
});

test('a focused pinned editor above the results stays out of the sample, an overlapping editor stops collection', async () => {
  const a = await feedImage(0), b = await feedImage(1250);
  const pinned = visualSequence(114);
  assert.equal((await pinned.swipe(a, b)).minPx, 1250);
  const overlap = visualSequence(366);
  assert.equal((await overlap.swipe(a, b)).minPx, undefined);
  assert.deepEqual(overlap.counts(), [0, 1]);
  const filters = visualSequence(114, 525);
  assert.equal((await filters.swipe(a, b)).minPx, 1250 - 144);
  assert.equal((await filters.swipe(b, await feedImage(2570))).continuousMinPx, 2570 - 144);
  assert.equal((await visualSequence(114, 825).swipe(a, b)).minPx, undefined);
});

test('a changed window, conflicting columns, repeated patterns and no visual overlap do not prove distance', async () => {
  const a = await feedImage(0), b = await feedImage(1250);
  for (const [initial, final, changed] of [
    [a, b, true], [a, await feedImage(1250, 1300)], [a, await feedImage(2570)],
    [await feedImage(0, 0, true), await feedImage(1250, 1250, true)], [a, Buffer.from('not png')],
  ]) {
    const route = visualSequence();
    const evidence = await route.swipe(initial, final, true, changed);
    assert.equal(evidence.minPx, undefined);
    assert.equal(evidence.newLabels, 1);
    assert.equal(route.counts()[1], 1);
  }
});
