import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { changedVisualTarget } from '../../../dist/ai/conversation/visual-change.js';

const center = { x: .5, y: .5 };
async function frame({ mark = false, background = 'white', x = .5, y = .5, width = 288, height = 512 } = {}) {
  const image = sharp({ create: { width, height, channels: 3, background } });
  if (mark) {
    const input = { create: { width: 14, height: 12, channels: 3, background: '#24548c' } };
    image.composite([{ input, left: Math.round(width * x) - 7, top: Math.round(height * y) - 6 }]);
  }
  return image.png().toBuffer();
}

test('new local detail survives a recheck even when the rest of the screen changes', async () => {
  for (const geometry of [{}, { width: 512, height: 288 }]) {
    const old = await frame(geometry);
    const current = await frame({ ...geometry, mark: true });
    const recheck = await sharp(current).composite([{
      left: 15, top: 70, input: { create: { width: 35, height: 16, channels: 3, background: 'black' } },
    }]).png().toBuffer();
    assert.equal(await changedVisualTarget(old, current, recheck, center), true);
  }
});

test('unrelated changes, old details, solid fills and local motion cannot support a visual result', async () => {
  const blank = await frame();
  const mark = await frame({ mark: true });
  const other = await frame({ mark: true, x: .7 });
  const solid = await frame({ background: '#a1a1a1' });
  const recolored = await frame({ mark: true, background: '#a1a1a1' });
  const moving = await frame({ mark: true, x: .51 });
  for (const [a, b, c] of [
    [blank, other, other], [mark, mark, mark], [mark, blank, blank], [blank, solid, solid],
    [mark, recolored, recolored], [blank, mark, moving], [blank, mark, blank],
  ]) assert.equal(await changedVisualTarget(a, b, c, center), false);
});

test('only a bounded scale change with the same centred shape can survive an animation', async () => {
  const base = await frame({ width: 576, height: 1024, background: '#c5c5c5' });
  const badge = (radius, dx = 0, inner = '#e32127') => sharp(base).composite([{
    left: 288 + dx - radius, top: 512 - radius,
    input: Buffer.from(`<svg width="${2 * radius}" height="${2 * radius}" viewBox="-12 -12 24 24">
      <circle r="12" fill="#3055ca"/><circle r="8" fill="white"/><circle r="5" fill="${inner}"/>
    </svg>`),
  }]).png().toBuffer();
  const large = await badge(18);
  const small = await badge(12);
  assert.equal(await changedVisualTarget(base, large, small, center), true);
  assert.equal(await changedVisualTarget(base, small, large, center), true);
  for (const mismatch of [await badge(12, 6), await badge(12, 0, '#107590'), await badge(7), base]) {
    assert.equal(await changedVisualTarget(base, large, mismatch, center), false);
  }
  assert.equal(await changedVisualTarget(small, large, small, center), false);
});

test('visual evidence excludes system bars, invalid coordinates and incompatible screenshots', async () => {
  const blank = await frame();
  const mark = await frame({ mark: true });
  for (const y of [.035, .975]) {
    const bar = await frame({ mark: true, y });
    assert.equal(await changedVisualTarget(blank, bar, bar, { x: .5, y }), false);
  }
  for (const x of [NaN, Infinity, -1, 1.1]) {
    assert.equal(await changedVisualTarget(blank, mark, mark, { x, y: .5 }), false);
  }
  for (const bad of [Buffer.from('bad'), mark.subarray(0, 50), await frame({ mark: true, width: 296 })]) {
    assert.equal(await changedVisualTarget(blank, mark, bad, center), false);
  }
});
