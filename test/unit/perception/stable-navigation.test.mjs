import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { stableNavigation } from '../../../dist/perception/image/stable-navigation.js';

const bar = 24 / 720;
function icon(name, bbox, confidence = .94, scale = 1) {
  const [l, t, r, b] = bbox;
  return { name, confidence, bbox: bbox.map(n => n * scale), x: (l + r) / 720, y: (t + b) / 1440 };
}
const search = icon('magnifying-glass', [290, 36, 310, 56]);
const back = icon('chevron-left', [16, 36, 28, 56]);
const status = icon('battery-full', [290, 5, 310, 14]);
const icons = [status, search, back];

function frame({ video = '#ddd', clock = '#123', stroke = '#aaa', move = 0, overlay = '', scale = 1 } = {}) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${360 * scale}" height="${720 * scale}" viewBox="0 0 360 720">
    <rect width="360" height="720" fill="${video}"/>
    <rect width="360" height="72" fill="black"/>
    <rect width="360" height="24" fill="${clock}"/>
    <path d="M27 37 L17 46 L27 55" stroke-width="2" stroke="#aaa" fill="none"/>
    <g transform="translate(${move},0)" stroke="${stroke}" stroke-width="2" fill="none">
      <circle cx="298" cy="44" r="7"/>
      <path d="M303 49 L309 55"/>
    </g>
    ${overlay}
  </svg>`)).png().toBuffer();
}

test('the same search and back controls survive changing video and status pixels at multiple resolutions', async () => {
  for (const scale of [1, 3]) {
    const before = await frame({ scale });
    const after = await frame({ scale, video: 'orange', clock: 'red' });
    const latest = await frame({ scale, video: 'blue', clock: 'white' });
    const seen = icons.map(item => icon(item.name, item.bbox, item.confidence, scale));
    for (const [kind, expected] of [['search', search], ['back', back]]) {
      const hit = await stableNavigation(before, after, seen, bar, kind);
      assert.equal(hit?.name, expected.name);
      assert.equal(hit.x, expected.x);
      assert.equal(hit.y, expected.y);
      assert.equal(await hit.matches(latest), true);
    }
  }
});

test('reject an obscured or moved target, a changed toolbar, or a different frame size at either check', async () => {
  const first = await frame();
  const second = await frame({ video: 'purple' });
  const hit = await stableNavigation(first, second, icons, bar);
  assert.ok(hit);
  for (const other of [
    await frame({ move: 1 }),
    await frame({ stroke: '#999' }),
    await frame({ overlay: '<rect x="281" y="35" width="35" height="25" fill="gray"/>' }),
    await frame({ overlay: '<rect width="360" height="720" fill="black" opacity=".4"/>' }),
    await frame({ overlay: '<rect x="160" y="54" width="28" height="2" fill="white"/>' }),
    await frame({ scale: 2 }),
    first.subarray(0, 32),
  ]) {
    assert.equal(await stableNavigation(first, other, icons, bar), undefined);
    assert.equal(await hit.matches(other), false);
  }
  assert.equal(await hit.matches(second), true);
});

test('reject unverified status insets, low scores, duplicates, conflicting buttons, and arbitrary coordinates', async () => {
  const first = await frame();
  const second = await frame({ video: 'purple' });
  for (const inset of [undefined, NaN, 0, -1, 37 / 720, 1]) {
    assert.equal(await stableNavigation(first, second, icons, inset), undefined);
  }
  for (const candidates of [
    [back], [{ ...search, name: 'heart' }], [{ ...search, confidence: .89 }],
    [search, icon(search.name, [240, 35, 260, 55], .3)],
    [search, icon('share', [300, 36, 320, 56])],
    [icon(search.name, [290, 10, 310, 30])], [icon(search.name, [290, 410, 310, 430])],
    [{ ...search, x: .3 }], [{ ...search, bbox: [NaN, 2, 5, 7] }], [{ ...search, bbox: undefined }],
  ]) {
    assert.equal(await stableNavigation(first, second, candidates, bar), undefined);
  }
  const duplicateBack = [back, icon('arrow-left', [30, 35, 50, 55])];
  assert.equal(await stableNavigation(first, second, duplicateBack, bar, 'back'), undefined);
});

test('even a confident detection must contain visible detail in the original pixels', async () => {
  for (const stroke of ['black', '#222']) {
    const first = await frame({ stroke, overlay: '<rect x="302" y="43" width="1" height="1" fill="white"/>' });
    assert.equal(await stableNavigation(first, first, icons, bar), undefined);
  }
});
