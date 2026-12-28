import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createPlayback } from '../../../dist/features/video/recording-playback.js';
import { finderPlayer, finderTrack, rewindFinder, sameTrack, verifiedRestart } from '../../../dist/features/video/finder-progress.js';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';

const page = {
  app: 'com.tencent.mm', window: '.plugin.finder.ui.FinderHomeAffinityUI',
  windowIdentity: 'player-1', width: 1080, height: 2310, rotation: 0, controls: [], visualEditorInactive: true,
};

// Synthetic dark player chrome. The rail changes position with the caption
// and system insets, so a fixed swipe coordinate must not pass these tests.
async function png(fraction, y = 1767, line = true) {
  const { width, height } = page;
  const pixels = Buffer.alloc(width * height * 3, 21);
  function box(x, top, w, h, gray) {
    for (let row = top; row < top + h; row++) {
      const at = 3 * (row * width + x);
      pixels.fill(gray, at, at + 3 * w);
    }
  }
  for (let x = 64; x < 470; x += 32) box(x, y - 62, 21, 23, 230);
  if (line) {
    box(48, y - 2, 984, 5, 45);
    const size = Math.round(984 * fraction);
    box(48, y - 2, size, 5, 108);
    if (size > 3) box(48 + size - 3, y - 2, 3, 1, 90);
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
}
const frame = (image, fields = {}) => verifiedAndroidVisualView({ ...page, ...fields }, 'verified', image);

test('a translucent rail above a black toolbar is measured without a package or activity allowlist', async () => {
  const { width, height } = page;
  const image = async (fraction, shade) => {
    const raw = Buffer.alloc(width * height, 0);
    const y = Math.round(height * .9);
    for (let row = 0; row < y + 3; row++)
      for (let x = 0; x < width; x++) {
        const background = shade + Math.round(12 * x / width);
        const amount = x < 48 + 984 * fraction ? .37 : .1;
        raw[row * width + x] = row >= y - 2 && x >= 48 && x < width - 48
          ? Math.round(background + (255 - background) * amount) : background;
      }
    for (let row = y - 74; row < y - 51; row++)
      for (let x = 57; x < 600; x += 33) raw.fill(220, row * width + x, row * width + x + 22);
    return sharp(raw, { raw: { width, height, channels: 1 } }).png().toBuffer();
  };
  const a = await image(.19, 1), b = await image(.62, 39);
  const view = frame(a, { app: 'sample.player', window: '.AnyVideo' });
  assert.ok(finderPlayer(view));
  const before = await finderTrack(a, view), after = await finderTrack(b, view);
  assert.ok(Math.abs(before.percent - 19) < .15);
  assert.ok(Math.abs(after.percent - 62) < .15);
  assert.ok(sameTrack(before, after));
});

test('Channels measures the rail and rechecks its location before a single rewind', async () => {
  const a = await png(.42, 1837), b = await png(.43, 1837);
  const track = await finderTrack(a, page);
  assert.ok(await finderTrack(await png(693 / 984), page));
  assert.ok(Math.abs(track.percent - 42) < .1);
  const actions = [];
  const device = { perform: async step => actions.push(step) };
  const signal = new AbortController().signal;
  await rewindFinder(device, frame(a), track, frame(b), signal);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'swipe');
  assert.ok(Math.abs(actions[0].from.y * 2309 - 1837) <= 1);
  assert.ok(actions[0].from.x > .4 && actions[0].to.x < .045);
  assert.equal(await finderTrack(await png(.7, 1837, false), page), undefined);
  for (const fresh of [
    frame(a), frame(await png(.43, 1754)), frame(b, { windowIdentity: 'other' }),
    frame(b, { visualEditorInactive: false }), frame(await png(.08, 1837)),
  ]) await assert.rejects(rewindFinder(device, frame(a), track, fresh, signal));
  assert.equal(actions.length, 1);
});

test('a delayed first visible frame after a seek must agree with the observed playback rate', async () => {
  const rail = await finderTrack(await png(.61), page);
  const before = { ...rail, observedAt: 1000, percent: 61 };
  const moved = { ...rail, observedAt: 4000, percent: 64 };
  const after = { ...rail, observedAt: 11200, percent: 6.1 };
  assert.equal(verifiedRestart(before, moved, after, 4800), true);
  assert.equal(verifiedRestart(before, moved, { ...after, percent: 14 }, 4800), false);
  assert.equal(verifiedRestart(before, moved, { ...after, observedAt: 30000 }, 4800), false);
  assert.equal(verifiedRestart(before, moved, { ...after, percent: 65 }, 4800), false);
});

test('minor caption raster changes are tolerated, while different captions fail closed', async () => {
  const a = await finderTrack(await png(.89), page);
  const b = await finderTrack(await png(.91), page);
  b.key = 'changed';
  b.caption[1] ^= 255;
  b.caption[2] ^= 255;
  assert.equal(sameTrack(a, b), true);
  b.caption.fill(255, 0, 128);
  assert.equal(sameTrack(a, b), false);
});

test('a countdown-only Android player verifies the same video after seek and a near-end loop', async () => {
  const start = await png(.41), later = await png(.42), reset = await png(.008);
  let current = start, actions = 0, reads = 0;
  const moving = await png(.43);
  const device = {
    snapshot: async () => frame(++reads === 4 ? moving : current),
    screenshot: async () => assert.fail('use the verified Android observation'),
    perform: async () => { actions++; current = reset; },
  };
  const player = createPlayback(device, 'android:test', 'video', new AbortController().signal,
    async () => assert.fail('a verified track does not need OCR'));
  await player.prepare(false, true);
  current = later;
  await player.prepare(true);
  assert.equal(actions, 1);
  current = await png(.58);
  assert.equal(await player.ended(), false);
  current = await png(.64, 1840);
  await assert.rejects(player.ended(), /RECORDING_PAGE_CHANGED/);
  current = await png(.98);
  assert.equal(await player.ended(), false);
  current = await png(.014);
  assert.equal(await player.ended(), true);
});

test('a Channels crop waits for two in-stream wraps and never counts the preflight observation', async () => {
  let current = await png(.985);
  const device = {
    snapshot: async () => frame(current), perform: assert.fail, screenshot: assert.fail,
  };
  const player = createPlayback(device, 'android:test', 'video', new AbortController().signal);
  await player.prepare(false, true);
  player.beginLoop();
  const advance = async fraction => { current = await png(fraction); return player.ended(); };
  assert.equal(await advance(.02), false);
  assert.equal(player.seekAt(), undefined);
  assert.equal(await advance(.966), false);
  assert.equal(await advance(.028), false);
  const first = player.seekAt();
  assert.ok(first > 0);
  assert.equal(await advance(.6), false);
  assert.equal(await advance(.994), false);
  assert.equal(await advance(.017), true);
  assert.equal(player.seekAt(), first);
  assert.equal(player.capturingLoop(), true);
});
