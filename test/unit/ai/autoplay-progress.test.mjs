import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { nativeDispatcher } from '../../../dist/ai/conversation/dispatch.js';
import { ConversationProgress } from '../../../dist/ai/conversation/progress.js';
import { observationId } from '../../../dist/execution/guards.js';
import { swipePreview, swipePreviewChanged } from '../../../dist/perception/image/matching.js';

test('autoplay and changing subtitles cannot reset progress or authorize a duplicate list swipe', async () => {
  const identity = 'android:example';
  const view = {
    app: 'com.tencent.mm', window: '.Search', width: 256, height: 548, rotation: 0, controls: [],
    windowIdentity: 'window', visualFallback: { fingerprint: 'first-page' },
    visualMotion: { left: 0.01, top: 0.2, right: 0.49, bottom: 0.5 },
  };
  const captures = await Promise.all(['black', 'white'].map(async color => ({
    frame: await sharp({ create: { width: 256, height: 548, channels: 3, background: '#e5e5e5' } })
      .composite([{ left: 5, top: 111, input: { create: { width: 118, height: 160, channels: 3, background: color } } }])
      .png().toBuffer(),
    screenText: new Map([['v1', { text: color, x: 0.2, y: 0.4 }]]),
  })));
  const previews = await Promise.all(captures.map(({ frame }) => swipePreview(frame)));
  assert.ok(swipePreviewChanged(...previews));
  const actions = [];
  const device = { snapshot: async () => view, perform: async step => { actions.push(step); } };
  const signal = AbortSignal.timeout(5000);
  const tracker = new ConversationProgress();
  const { dispatch } = nativeDispatcher(device, identity, 'android', signal, signal, async () => {}, {}, undefined, {});
  const swipe = (index, observed, lastDispatch = '') =>
    dispatch('swipe', { direction: 'up' }, 'scroll', view, {
      page: observationId(identity, view, { kind: 'check' }), captured: captures[index],
      native: observed.native, pixels: previews[index], lastDispatch, checkTarget() {}, beforeDispatch() {},
    });
  const initial = await tracker.observe(identity, view, captures[0]);
  const first = await swipe(0, initial);
  assert.equal(first.outcome, 'dispatched');
  tracker.afterDecision('swipe', first.outcome);
  const same = await tracker.observe(identity, view, captures[1]);
  assert.equal(same.unchanged, 1);
  assert.ok(tracker.stillAtStart);
  assert.equal((await swipe(1, same, first.signature)).outcome, 'NO_PROGRESS');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].from.x, 0.5);
  assert.equal(actions[0].duration, 700);
  view.visualFallback = { fingerprint: 'next-page' };
  const moved = await tracker.observe(identity, view, captures[1]);
  assert.equal(moved.unchanged, 0);
  assert.equal(tracker.stillAtStart, false);
  assert.equal((await swipe(1, moved, first.signature)).outcome, 'dispatched');
  assert.equal(actions.length, 2);
});
