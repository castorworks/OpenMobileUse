import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import sharp from 'sharp';
import { ConversationProgress } from '../../../dist/ai/conversation/progress.js';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';

const identity = 'android:feed';
const view = { app: 'example.stream', window: '.Feed', width: 200, height: 400, rotation: 0, controls: [] };

test('autoplay cannot keep a loop of unavailable tools and waits alive, and verified evidence survives', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const frames = await Promise.all(['red', 'blue', 'green'].map(background =>
    sharp({ create: { width: 200, height: 400, channels: 3, background } }).png().toBuffer()));
  let index = 0;
  const phone = {
    snapshot: async () => verifiedAndroidVisualView({
      ...view, windowIdentity: 'feed', visualStatusBarHeight: 15, visualEditorInactive: true,
    }, 'frame-' + index, frames[index++ % frames.length]),
    screenshot: assert.fail, perform: assert.fail, back: assert.fail,
  };
  const calls = ['save_finding', 'tap', 'wait', 'wait', 'tap', 'back', 'wait', 'tap', 'swipe', 'back'];
  const events = [], records = [], hints = [];
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    const name = calls[hints.length];
    assert.ok(name, 'the first six rejections should exhaust the recovery budget');
    hints.push(obs.nextDecision);
    const args = name === 'save_finding' ? { target: obs.screenText[0].ref } : {};
    if (!['wait', 'save_finding'].includes(name))
      assert.ok(!tools.some(tool => tool.function.name === name));
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: obs.observationId, function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] };
  };
  const result = await runConversation(phone, identity, 'android', [{ user: '记下标题并搜索后续视频' }], decide,
    AbortSignal.timeout(10_000), async step => records.push(step.action), (_name, state) => events.push(state),
    () => true, undefined, false, undefined, async () => [{ text: '推荐视频', x: .5, y: .3, confidence: .99 }],
    { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(result.reason, 'NO_PROGRESS');
  assert.equal(result.status, 'failed');
  assert.equal(result.stopRetry, true);
  assert.equal(result.modelCalls, calls.length);
  assert.equal(events.filter(state => state === 'TOOL_UNAVAILABLE').length, 6);
  assert.ok(hints.some(hint => hint?.includes('different route')));
  assert.deepEqual(records, ['checkScreenText', 'pause', 'pause', 'pause']);
  assert.equal(result.evidence[0].fields[0].value, '推荐视频');
  assert.match(result.answer, /推荐视频/);
  assert.match(result.answer, /画面持续变化/);
});

test('a newly checked toolbar ref earns a decision without replenishing an exhausted budget', async () => {
  const tracker = new ConversationProgress();
  const observe = eligible => tracker.observe(identity, view, {
    dynamicRead: true, screenText: new Map(), matched: new Map(eligible ? [['navIcon', {}]] : []),
  });
  await observe(false);
  for (let i = 0; i < 6; i++) tracker.afterDecision('press', 'TOOL_UNAVAILABLE');
  await observe(true);
  assert.equal(tracker.stalled, false);
  tracker.afterDecision('wait', 'dispatched');
  await observe(true);
  assert.equal(tracker.stalled, true);
});

test('changing captions and pixels cannot renew waits, but an arriving editor gets a decision at the limit', async () => {
  const tracker = new ConversationProgress();
  const observe = (i, patch = {}) => tracker.observe(identity, { ...view, visualFallback: { fingerprint: String(i) }, ...patch },
    { dynamicRead: true, screenText: new Map([['v1', { text: 'caption ' + i }]]) });
  await observe(0);
  for (let i = 1; i < 12; i++) {
    tracker.afterDecision('wait', 'dispatched');
    await observe(i);
    assert.equal(tracker.stalled, false);
  }
  tracker.afterDecision('wait', 'dispatched');
  const editor = { ...view, controls: [{ id: 'search', editable: true, enabled: true, role: 'EditText',
    labels: ['Search'], bounds: { x: 10, y: 40, width: 180, height: 24 } }] };
  await observe(12, editor);
  assert.equal(tracker.stalled, false);
  tracker.afterDecision('inspect_screen', 'observed');
  await observe(13, editor);
  assert.equal(tracker.stalled, true);
});

test('new windows, navigation and newly verified evidence allow recovery after rejected tools', async () => {
  const tracker = new ConversationProgress();
  const observe = window => tracker.observe(identity, { ...view, window }, { screenText: new Map() });
  await observe('feed');
  const reject = () => {
    for (let i = 0; i < 5; i++) tracker.afterDecision('tap', 'TOOL_UNAVAILABLE');
    assert.ok(tracker.recoveryHint);
    assert.equal(tracker.stalled, false);
  };
  reject();
  await observe('results');
  assert.equal(tracker.recoveryHint, undefined);
  reject();
  tracker.afterDecision('swipe', 'dispatched');
  assert.equal(tracker.recoveryHint, undefined);
  reject();
  tracker.advanced();
  assert.equal(tracker.recoveryHint, undefined);
  reject();
});
