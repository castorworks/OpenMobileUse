import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { decodeAndroidFrame, localVideoFrame } from '../../../dist/devices/android/raw-screen.js';

const view = { width: 2, height: 1 };
const rgba = Buffer.from([34, 45, 56, 255, 67, 78, 89, 255]);
function raw(format = 1, gamut = 1, pixels = rgba) {
  const header = Buffer.alloc(16);
  [2, 1, format, gamut].forEach((n, i) => header.writeUInt32LE(n, i * 4));
  return Buffer.concat([header, pixels]);
}

test('host PNG encoding preserves colors and display dimensions without retaining an alpha channel', async () => {
  const png = await decodeAndroidFrame(raw(), view);
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [2, 1, 3]);
  assert.deepEqual([...data], [34, 45, 56, 67, 78, 89]);
});

test('ambiguous raw Android frames fall back to Appium and never become action evidence', async () => {
  for (const sample of [Buffer.alloc(0), raw().subarray(0, -1), raw(2), raw(1, 0),
    raw(1, 1, Buffer.alloc(8)), Buffer.concat([raw(), Buffer.of(0)])])
    assert.equal(await decodeAndroidFrame(sample, view), undefined);
  assert.equal(await decodeAndroidFrame(raw(), { width: 1, height: 2 }), undefined);
  assert.equal(await localVideoFrame('test', { ...view, app: 'example.app' }), undefined);
});
