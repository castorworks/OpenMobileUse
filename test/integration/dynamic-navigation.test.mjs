import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import sharp from 'sharp';
import { chatArguments } from '../helpers/chat-call.mjs';
import { runConversation } from '../helpers/intent.mjs';
import { transitionDelay } from '../../dist/ai/conversation/conversation.js';
import { inspectFrame } from '../../dist/ai/conversation/perception.js';
import { inspectToolbar, navigationKind } from '../../dist/ai/conversation/dynamic-navigation.js';
import { verifiedAndroidVisualView, visualView } from '../../dist/perception/capture.js';
import { isImageTarget } from '../../dist/perception/image/matching.js';

const id = 'android:toolbar';
const base = { app: 'example.stream', window: 'Feed', windowIdentity: 'feed-1',
  width: 360, height: 720, rotation: 0, visualStatusBarHeight: 24, visualEditorInactive: true, controls: [] };
const search = { name: 'magnifying-glass', confidence: .94, bbox: [290, 36, 310, 56], x: 300 / 360, y: 46 / 720 };
const detect = async () => ({ iconStatus: 'ok', icons: [
  search, { name: 'heart', confidence: .99, bbox: [303, 475, 325, 498], x: .87, y: .68 },
] });
const recognize = async () => [{ text: '推荐', confidence: .96, x: .64, y: .064 },
  { text: '关注', confidence: .97, x: .87, y: .72 }];
const images = await Promise.all(['red', 'blue', 'green', 'orange'].map((color, i) =>
  sharp(Buffer.from(`<svg width="360" height="720" xmlns="http://www.w3.org/2000/svg">
    <rect width="360" height="720" fill="${color}"/>
    <rect y="24" width="360" height="74" fill="#111"/>
    <path d="M84 242 L99 252 L84 262 Z" fill="white" stroke="black"/>
    <g stroke="white" stroke-width="2" fill="none" transform="translate(${i === 3 ? 5 : 0} 0)">
      <circle cx="298" cy="44" r="7"/><path d="M303 49 L309 55"/>
    </g></svg>`)).png().toBuffer()));
const frame = (i, patch = {}, bind = verifiedAndroidVisualView) =>
  bind({ ...base, ...patch }, 'frame-' + i, images[i]);

function reply(obs, name, args) {
  return { role: 'assistant', content: null, tool_calls: [{
    id: obs.observationId, type: 'function', function: { name, arguments: chatArguments(name, obs.observationId, args) },
  }] };
}

async function navigate({ user, destination, choose, image = images[0], coordinate = false }) {
  const taps = [], steps = [];
  let reads = 0, scans = 0, inspected;
  const source = verifiedAndroidVisualView({
    ...base, visualMotion: { left: .05, right: .48, top: .17, bottom: .53 },
  }, 'frame-0', image);
  const device = {
    snapshot: async () => {
      if (!taps.length) {
        assert.equal(++reads, 1, 'no second capture before dispatch');
        return source;
      }
      return { ...base, window: destination, windowIdentity: 'next', controls: [{
        id: 'heading', labels: [destination], role: 'TextView', editable: false, enabled: true, focused: false,
        secret: false, bounds: { x: 25, y: 37, width: 220, height: 32 },
      }] };
    },
    screen: { getLockState: async () => ({ power: 'awake', lock: 'unlocked' }) },
    isLocked: async () => false, screenshot: assert.fail,
    perform: async (step, view) => {
      assert.equal(reads, 1);
      assert.equal(view, source);
      taps.push(step);
    },
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const schema = name => tools.find(t => t.function.name === name)?.function.parameters.properties;
    if (taps.length) {
      assert.equal(obs.controls[0].label, destination);
      return reply(obs, 'finish', { message: destination, evidence: obs.controls[0].ref });
    }
    assert.equal(obs.singleFrame, true);
    assert.equal(obs.dynamicRead, undefined);
    assert.equal(obs.visualMotion, undefined);
    assert.ok(messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')));
    assert.ok(schema('tap_visual'));
    assert.ok(schema('swipe'));
    return choose(obs, schema);
  };
  const result = await runConversation(device, id, 'android', [{ user }], decide,
    AbortSignal.timeout(10_000), async step => steps.push(step), () => {}, () => true, undefined,
    true, undefined, async image => { inspected = image; scans++; return recognize(); },
    { detectIcons: async image => { assert.equal(image, inspected); return detect(); } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(scans, 1);
  assert.equal(reads, 1);
  assert.deepEqual(steps.map(step => step.action), [coordinate ? 'tap' : 'tapImage', 'check']);
  if (coordinate) assert.deepEqual({ x: steps[0].x, y: steps[0].y }, taps[0].point);
  else assert.ok(isImageTarget(steps[0].anchor));
  return taps;
}

test('a feed decision uses the same frame for text, icons and visual tools, then verifies the destination', async () => {
  const taps = await navigate({ user: '点击搜索，打开搜索框', destination: '搜索框', choose(obs, schema) {
    const icon = obs.screenText.find(line => line.source === 'iconLens');
    assert.equal(icon.text, 'magnifying-glass');
    assert.deepEqual(schema('tap').target.enum, obs.screenText.map(line => line.ref));
    assert.ok(obs.screenText.some(line => line.text === '推荐'));
    assert.ok(!schema('finish').evidence.enum.includes(icon.ref));
    assert.ok(!schema('save_finding').target.enum.includes(icon.ref));
    return reply(obs, 'tap', { target: icon.ref });
  } });
  assert.deepEqual(taps, [{ kind: 'tap', point: { x: .8333, y: .0639 } }]);
});

test('a visual tap inside the moving video opens the player without comparing playback pixels', async () => {
  const point = { x: .25, y: .35 };
  const taps = await navigate({ user: '打开第一个视频', destination: '视频播放页',
    choose: obs => reply(obs, 'tap_visual', { ...point, label: '第一个视频' }) });
  assert.deepEqual(taps, [{ kind: 'tap', point }]);
});

test('a live visual target does not require a unique replay patch or a separate action review', async () => {
  const image = await sharp({ create: { width: base.width, height: base.height, channels: 3, background: 'navy' } })
    .png().toBuffer();
  const point = { x: .3, y: .4 };
  const taps = await navigate({ user: '点击删除', destination: '完成', image, coordinate: true,
    choose: obs => reply(obs, 'tap_visual', { ...point, label: '删除' }) });
  assert.deepEqual(taps, [{ kind: 'tap', point }]);
});

test('the recording planner sees repeated query text and the player with no additional review', async t => {
  const delays = [];
  t.mock.method(timers, 'setTimeout', async ms => { delays.push(ms); });
  let reads = 0, taps = 0;
  const source = [
    { text: 'Rivers', x: .3, y: .08, confidence: .98 },
    { text: 'Rivers', x: .3, y: .3, confidence: .95 },
    { text: 'North fork', x: .25, y: .41, confidence: .96 },
    { text: 'weak', x: .3, y: .5, confidence: .4 },
  ];
  const player = [{ text: 'North fork', x: .3, y: .79, confidence: .99 }];
  const device = {
    snapshot: async () => {
      assert.equal(reads, taps);
      if (taps) assert.deepEqual(delays, [500]);
      return verifiedAndroidVisualView({ ...base, windowIdentity: taps ? 'player' : 'results' },
        'live-' + reads, images[reads++]);
    },
    screenshot: assert.fail,
    perform: async step => {
      assert.deepEqual(step, { kind: 'tap', point: { x: .25, y: .41 } });
      taps++;
    },
  };
  const model = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    assert.notEqual(tools[0].function.name, 'verify_goal');
    if (!taps) assert.deepEqual(obs.repeatedText, source.slice(0, 2).map(({ x, y, text }) => ({ x, y, text })));
    assert.equal(obs.screenText.length, 1);
    const ref = obs.screenText[0].ref;
    return taps ? reply(obs, 'finish', { evidence: ref, message: 'Playing North fork' }) : reply(obs, 'tap', { target: ref });
  };
  const result = await runConversation(device, id, 'android', [{ user: 'Search Rivers and open the first video' }], model,
    AbortSignal.timeout(5000), async () => {}, () => {}, () => true, undefined, false, undefined,
    async () => taps ? player : source, { recordingNavigation: true, detectIcons: async () => ({ iconStatus: 'ok', icons: [] }) });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.completion.method, 'direct');
  assert.equal(result.modelCalls, 2);
  assert.equal(reads, 2);
  assert.equal(taps, 1);
});

test('settling times follow the dispatched operation and skip observation tools', () => {
  assert.equal(transitionDelay('tap_visual', '搜索'), 1500);
  assert.equal(transitionDelay('tap', 'Search'), 1500);
  assert.equal(transitionDelay('input_focused'), 500);
  assert.equal(transitionDelay('swipe'), 800);
  assert.equal(transitionDelay('back'), 700);
  assert.equal(transitionDelay('launch_app'), 2000);
  assert.equal(transitionDelay('wait'), 0);
  assert.equal(transitionDelay('save_finding'), 0);
});

test('empty labels and icons trigger bounded re-observation without replaying a gesture', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  for (const recovers of [true, false]) {
    let reads = 0, icons = 0, plans = 0;
    const phone = {
      snapshot: async () => verifiedAndroidVisualView({ ...base }, 'scene-' + reads, images[reads++]),
      screenshot: assert.fail, perform: assert.fail,
    };
    const decide = async (messages, tools, deadline, count) => {
      count();
      plans++;
      assert.equal(reads, 3);
      const obs = JSON.parse(messages.at(-1).content);
      assert.equal(obs.screenText[0].text, '推荐');
      return reply(obs, 'finish', { evidence: obs.screenText[0].ref, message: '推荐' });
    };
    const result = await runConversation(phone, id, 'android', [{ user: '确认当前页面' }], decide,
      AbortSignal.timeout(10_000), async () => {}, () => {}, () => true, undefined, false, undefined,
      async () => recovers && reads === 3 ? recognize() : [],
      { detectIcons: async () => { icons++; return { iconStatus: 'ok', icons: [] }; } });
    assert.equal(reads, 3);
    assert.equal(icons, 3);
    assert.equal(plans, recovers ? 1 : 0);
    if (recovers) assert.equal(result.status, 'succeeded', result.reason);
    else assert.equal(result.reason, 'SCREEN_TEXT_UNAVAILABLE');
  }
});

test('read-only evidence on a moving feed still requires independent frames and offers no gesture', async () => {
  let reads = 0;
  const phone = { snapshot: async () => frame(reads++), screenshot: assert.fail, perform: assert.fail };
  const decide = async (messages, tools, deadline, count) => {
    count();
    assert.equal(reads, 2);
    assert.ok(!messages.some(m => Array.isArray(m.content)));
    assert.ok(!tools.some(t => ['tap', 'tap_visual', 'swipe'].includes(t.function.name)));
    const obs = JSON.parse(messages.at(-1).content);
    assert.equal(obs.dynamicRead, true);
    return reply(obs, 'finish', { evidence: obs.screenText[0].ref, message: '推荐' });
  };
  const result = await runConversation(phone, id, 'android', [{ user: '读取当前标题' }], decide,
    AbortSignal.timeout(10_000), async () => {}, () => {}, () => true, undefined, true, undefined,
    recognize, { intent: { observeOnly: false, readOnly: true, requested: [] }, detectIcons: assert.fail });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(reads, 3);
});

test('a toolbar ref expires on dispatch, including failed revalidation', async () => {
  const signal = AbortSignal.timeout(10_000);
  const first = frame(0), second = frame(1);
  for (const next of [frame(3), frame(2, { windowIdentity: 'other' }), frame(2, { visualEditorInactive: false }),
    frame(2, { visualStatusBarHeight: 25 }), frame(2, { recognitionStatusBarHeight: 0 }),
    frame(2, {}, visualView), first, second]) {
    let fresh = second;
    const device = { snapshot: async () => fresh, perform: assert.fail, screenshot: assert.fail };
    const captured = await inspectFrame(device, id, first, signal, {
      inspectScreen: true, sendImage: false, allowDynamicRead: true, recognizeText: recognize,
    });
    const { target } = await inspectToolbar(device, first, captured, 'search', signal, detect);
    fresh = next;
    await assert.rejects(target.tap(id, () => {}), /STALE_OBSERVATION/);
    fresh = frame(2);
    await assert.rejects(target.tap(id, () => {}), /STALE_OBSERVATION/);
  }
});

test('only a requested navigation in an interactive task can offer a toolbar icon', () => {
  const operate = { observeOnly: false, requested: [] };
  assert.equal(navigationKind('打开视频号，搜索 DeepSeek，把第一个视频录制下来', operate), 'search');
  assert.equal(navigationKind('Go back to the previous page.', operate), 'back');
  for (const request of ['读取推荐页', '不要搜索', '读取“搜索”字样', 'Do not search'])
    assert.equal(navigationKind(request, operate), undefined);
  for (const intent of [{ observeOnly: true }, { readOnly: true }])
    assert.equal(navigationKind('搜索', { ...operate, ...intent }), undefined);
});
