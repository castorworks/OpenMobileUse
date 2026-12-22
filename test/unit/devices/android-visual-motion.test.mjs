import assert from 'node:assert/strict';
import test from 'node:test';
import { visualSample } from '../../../dist/devices/android/visual-motion.js';
import { checkVisualTarget } from '../../../dist/execution/guards.js';

const view = {
  app: 'com.tencent.mm', window: '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI',
  windowIdentity: 'window-a', width: 1080, height: 2310, rotation: 0,
};
function rect({ data, width }, x, y, w, h, color) {
  for (let row = y; row < y + h; row++) {
    const start = (row * width + x) * 3;
    data.fill(Buffer.from(color), start, start + w * 3);
  }
}
function grid(top = 134, bottom = 296, active = 0, tint = 39, height = 548) {
  const frame = { data: Buffer.alloc(256 * height * 3, 237), width: 256, height };
  rect(frame, 0, 0, 256, 89, [255, 255, 255]);
  rect(frame, top === 96 ? 211 : 177, 35, 35, 19, [0, 190, 91]);
  for (const side of [0, 1]) {
    const x = 5 + side * 126;
    rect(frame, x, top, 120, bottom - top, [side === active ? tint : 90, 86, 114]);
    if (bottom + 32 < frame.height) {
      rect(frame, x, bottom, 120, 32, [255, 255, 255]);
      rect(frame, x + 8, bottom + 10, 85, 10, [40, 40, 40]);
    }
  }
  return frame;
}
function autoplay(top, bottom, side) {
  const first = visualSample(view, grid(top, bottom, side));
  const next = visualSample(view, grid(top, bottom, side, 127), first);
  assert.notEqual(first.fingerprint, next.fingerprint);
  assert.ok(next.motion);
  return next;
}

test('one autoplaying search cover can change without changing the surrounding observation', () => {
  for (const [top, bottom] of [[96, 258], [134, 296], [89, 226], [360, 522], [423, 548]]) {
    for (const side of [0, 1]) {
      const sample = autoplay(top, bottom, side);
      const { left, top: y, right, bottom: end } = sample.motion;
      assert.ok(left >= side / 2 && right <= (side + 1) / 2);
      assert.ok(y <= top / 548 && end >= bottom / 548 && end <= 1);
      assert.equal(visualSample(view, grid(top, bottom, side, 184), sample), sample);
    }
  }
});

test('the same two-column playing cover is recognized on a 16:9 Android display', () => {
  const display = { ...view, height: 1920 };
  const frame = (color) => grid(134, 296, 0, color, 455);
  const playing = visualSample(display, frame(127), visualSample(display, frame(39)));
  assert.ok(playing.motion);
  assert.equal(visualSample(display, frame(184), playing), playing);
  const changed = frame(184);
  rect(changed, 139, 308, 10, 7, [95, 95, 95]);
  assert.notEqual(visualSample(display, changed, playing).fingerprint, playing.fingerprint);
});

test('a pale neighboring cover with white margins still allows only the playing video to change', () => {
  for (const side of [0, 1]) {
    const x = side === 0 ? 131 : 5;
    const frame = tint => {
      const image = grid(96, 258, side, tint);
      rect(image, x, 96, 120, 162, [248, 248, 248]);
      rect(image, x + 11, 145, 98, 40, [170, 170, 170]);
      return image;
    };
    const sample = visualSample(view, frame(125), visualSample(view, frame(40)));
    assert.ok(sample.motion);
    assert.equal(visualSample(view, frame(90), sample), sample);
    const changed = frame(90);
    rect(changed, x + 60, 156, 4, 4, [45, 45, 45]);
    assert.equal(visualSample(view, changed, sample).motion, undefined);
    for (const offset of [0, 60]) {
      const a = frame(40), b = frame(125);
      for (const image of [a, b]) rect(image, x + offset, 96, 60, 162, [248, 248, 248]);
      assert.equal(visualSample(view, b, visualSample(view, a)).motion, undefined);
    }
  }
});

test('a mask never moves with the list or transfers to another activity, window or display', () => {
  const sample = autoplay(134, 296, 0);
  for (const change of [{ app: 'other.app' }, { window: '.Other' }, { windowIdentity: 'window-b' },
    { width: 1079 }, { height: 2300 }, { rotation: 180 }]) {
    const current = visualSample({ ...view, ...change }, grid(), sample);
    assert.notEqual(current.fingerprint, sample.fingerprint);
    assert.equal(current.motion, undefined);
  }
  const overlay = grid(), title = grid(), tabs = grid(), other = grid();
  rect(overlay, 28, 182, 200, 64, [255, 255, 255]);
  rect(title, 8, 300, 30, 7, [128, 128, 128]);
  rect(tabs, 119, 69, 7, 3, [0, 0, 0]);
  rect(other, 181, 182, 19, 20, [110, 0, 0]);
  for (const frame of [overlay, title, tabs, other, grid(139, 301), grid(134, 296, 1)]) {
    const next = visualSample(view, frame, sample);
    assert.notEqual(next.fingerprint, sample.fingerprint);
    assert.equal(next.motion, undefined);
  }
});

test('unverified content, full-screen changes and overlays cannot establish a motion mask', () => {
  for (const changed of [{ app: 'other.app' }, { rotation: 90 }, { window: '.Chat' }, { windowIdentity: undefined }]) {
    const context = { ...view, ...changed };
    const first = visualSample(context, grid());
    assert.equal(visualSample(context, grid(134, 296, 0, 160), first).motion, undefined);
  }
  const first = visualSample(view, grid());
  for (const [x, y, width, height] of [[0, 0, 256, 548], [80, 150, 120, 110], [6, 300, 24, 7], [0, 30, 128, 290]]) {
    const frame = grid();
    rect(frame, x, y, width, height, [128, 126, 123]);
    const next = visualSample(view, frame, first);
    assert.notEqual(next.fingerprint, first.fingerprint);
    assert.equal(next.motion, undefined);
  }
  for (const region of [[176, 32, 40, 24], [127, 182, 4, 20], [131, 134, 120, 162]]) {
    const a = grid(), b = grid(134, 296, 0, 120);
    for (const frame of [a, b]) rect(frame, ...region, [255, 255, 255]);
    assert.equal(visualSample(view, b, visualSample(view, a)).motion, undefined);
  }
});

test('small changes outside a playing card cannot accumulate against a rolling baseline', () => {
  const sample = autoplay(134, 296, 0);
  const change = amount => {
    const frame = grid();
    rect(frame, 151, 189, 12, 12, [90 + amount, 86, 114]);
    return frame;
  };
  const noisy = visualSample(view, change(4), sample);
  assert.equal(noisy, sample);
  assert.notEqual(visualSample(view, change(7), noisy).fingerprint, sample.fingerprint);
});

test('verified Android status bar pixels do not affect the first or subsequent visual fingerprints', () => {
  const context = { ...view, visualStatusBarHeight: 102 };
  const frame = grid(), tick = grid(), first = visualSample(context, frame);
  rect(tick, 211, 16, 3, 3, [0, 0, 0]);
  rect(tick, 45, 12, 9, 8, [60, 60, 60]);
  assert.equal(visualSample(context, tick).fingerprint, first.fingerprint);
  assert.equal(visualSample(context, tick, first), first);
  assert.notEqual(visualSample(view, tick).fingerprint, visualSample(view, frame).fingerprint);
  for (const change of [{ visualStatusBarHeight: 100 }, { visualStatusBarHeight: undefined }, { windowIdentity: 'other' }])
    assert.notEqual(visualSample({ ...context, ...change }, tick, first).fingerprint, first.fingerprint);
  rect(tick, 211, 24, 3, 1, [0, 0, 0]);
  assert.notEqual(visualSample(context, tick, first).fingerprint, first.fingerprint);
});

test('bar changes coexist with autoplay without granting gestures on either excluded region', () => {
  const context = { ...view, visualStatusBarHeight: 102 };
  const frame = grid(), playing = grid(134, 296, 0, 127);
  rect(playing, 211, 16, 3, 3, [0, 0, 0]);
  const next = visualSample(context, playing, visualSample(context, frame));
  assert.ok(next.motion);
  assert.equal(visualSample(context, frame, next), next);
  const bar = { x: 0.8, y: 101 / 2309 }, safe = { x: 0.8, y: 102 / 2309 };
  const tap = point => ({ kind: 'tap', point });
  for (const current of [context, { ...context, visualMotion: next.motion }]) {
    for (const step of [tap(bar), { kind: 'visualTap', point: bar }, { kind: 'swipe', from: bar, to: safe },
      { kind: 'drag', from: safe, to: bar }])
      assert.throws(() => checkVisualTarget(current, step), /VISUAL_TARGET_UNCLEAR/);
    checkVisualTarget(current, tap(safe));
  }
  checkVisualTarget(view, tap(bar));
  assert.throws(() => checkVisualTarget({ ...context, visualMotion: next.motion }, tap({ x: 0.25, y: 0.35 })),
    /VISUAL_TARGET_UNCLEAR/);
});
