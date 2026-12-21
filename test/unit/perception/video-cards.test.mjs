import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { appendVideoRows, videoContactSheet, videoRows } from '../../../dist/perception/ocr/video-cards.js';

// Position identifies the caption. Cover colour can change independently
// during playback. Rectangles keep the fixture independent of host fonts.
function screen(ids = [1, 2, 3, 4], {
  top = 250, header = 255, gutter = 238, gap = 10, pitch = 471, divider = true, shift = 0, playback = 0,
} = {}) {
  const rect = (x, y, w, h, shade) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${shade},${shade},${shade})"/>`;
  const shapes = [rect(0, 0, 540, 1120, header), rect(0, top - gap, 540, 1120, gutter)];
  for (const [index, id] of ids.entries()) {
    const x = index % 2 ? 276 : 11;
    const y = top + Math.floor(index / 2) * pitch;
    shapes.push(rect(x, y, 252, pitch - 13, 255), rect(x, y, 252, 338, 20 * id + playback));
    if (id) shapes.push(rect(x + 24 * id, y + 351 + shift, 16, 10, 30));
  }
  if (!divider) shapes.push(rect(263, top, 13, 300, 100));
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="540" height="1120">${shapes.join('')}</svg>`))
    .removeAlpha().png().toBuffer();
}

test('the first page needs the filter strip and enough space above the first complete row', async () => {
  assert.equal((await videoRows(await screen(), true)).length, 2);
  for (const options of [{ top: 204 }, { header: 180 }]) {
    const png = await screen(undefined, options);
    assert.deepEqual(await videoRows(png, true), []);
    assert.equal((await videoRows(png, false)).length, 2);
  }
  assert.deepEqual(await videoRows(await screen(undefined, { top: 420 }), false), []);
});

test('a two-column grid needs narrow grey gutters, a centre divider and regular row spacing', async () => {
  for (const options of [{ gutter: 255 }, { gutter: 205 }, { gap: 3 }, { gap: 20 }, { divider: false }, { pitch: 488 }])
    assert.deepEqual(await videoRows(await screen(undefined, options), true), [], JSON.stringify(options));
});

test('matching both shifted captions replaces the clipped row even when its covers change', async () => {
  const first = await videoRows(await screen(), true);
  const next = await videoRows(await screen([3, 4, 5, 6], { top: 204, shift: 3, playback: 7 }), false);
  const known = [];
  assert.equal(appendVideoRows(known, first), true);
  const clippedHeight = (await sharp(known[1][0].pixels).metadata()).height;
  assert.equal(appendVideoRows(known, next), true);
  assert.equal(known.length, 3);
  assert.equal(known[0], first[0]);
  assert.equal(known[1], next[0]);
  assert.equal(known[2], next[1]);
  assert.ok((await sharp(known[1][0].pixels).metadata()).height > clippedHeight);
  assert.equal(appendVideoRows(known, [next[1]]), false);
  assert.equal(known.length, 3);
});

test('blank, duplicate, missing and reordered captions cannot extend or replace a verified prefix', async () => {
  assert.deepEqual(await videoRows(await screen([1, 2, 3, 0]), true), []);
  const empty = [];
  assert.equal(appendVideoRows(empty, await videoRows(await screen([1, 1, 2, 3]), true)), false);
  assert.deepEqual(empty, []);
  const first = await videoRows(await screen(), true);
  const known = [...first];
  assert.equal(appendVideoRows(known, []), false);
  for (const ids of [[3, 7, 5, 6], [7, 4, 5, 6], [4, 3, 5, 6], [3, 4, 5, 1], [3, 4, 5, 5]]) {
    const next = await videoRows(await screen(ids, { playback: 8 }), false);
    assert.equal(next.length, 2);
    assert.equal(appendVideoRows(known, next), false, JSON.stringify(ids));
    assert.equal(known.length, 2);
    assert.equal(known[1], first[1]);
  }
});

test('the contact sheet contains only the first N cards in reading order, including an odd final row', async () => {
  const rows = await videoRows(await screen(), true);
  assert.equal(appendVideoRows(rows, await videoRows(await screen([3, 4, 5, 6], { top: 204 }), false)), true);
  const sheet = await videoContactSheet(rows, 5);
  const { data, info } = await sharp(sheet).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [540, 1410]);
  const pixel = (x, y) => data[(info.width * y + x) * info.channels];
  assert.deepEqual([10, 480, 950].flatMap(y => [pixel(20, y), pixel(300, y)]), [20, 40, 60, 80, 100, 238]);
  for (let y = 940; y < info.height; y++) {
    const right = data.subarray((info.width * y + 276) * info.channels, info.width * (y + 1) * info.channels);
    assert.ok(right.every(value => value === 238), 'the sixth cover and caption must be absent');
  }
  for (const count of [0, 7]) await assert.rejects(videoContactSheet(rows, count), /FINDINGS_INCOMPLETE/);
});
