import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import sharp from 'sharp';
import { observationImage, verifiedAndroidVisualView } from '../../dist/perception/capture.js';
import { rapidOcrAvailable, recognizeRapidText, stopRapidOcr } from '../../dist/perception/ocr/rapidocr.js';
import { readScreenText } from '../../dist/perception/ocr/text.js';

const skip = !rapidOcrAvailable() && process.env.OMU_REQUIRE_RAPIDOCR !== '1'
  ? 'Bundled RapidOCR is not installed' : false;
after(stopRapidOcr);

test('RapidOCR ignores a duplicate in the status bar and locates the button just below it', { skip }, async () => {
  const size = { width: 1080, height: 2400 };
  const strip = await readFile(new URL('../fixtures/ocr-navigation.png', import.meta.url));
  const labels = (left, width) => sharp(strip).extract({ left, width, top: 0, height: 96 }).png().toBuffer();
  // Reuse the same glyphs on every host. The status bar contains both a
  // standalone distractor and an exact duplicate of the app's search button.
  const image = await sharp({ create: { ...size, channels: 3, background: 'white' } }).composite([
    { input: await labels(0, 540), left: 0, top: 0 },       // 首页, 搜索
    { input: await labels(300, 180), left: 840, top: 96 }, // 搜索
    { input: await labels(540, 540), left: 120, top: 900 }, // 消息, 我的
  ]).png().toBuffer();
  const signal = AbortSignal.timeout(30_000);
  const raw = await recognizeRapidText(image, size, signal);
  assert.equal(raw.filter(line => line.text === '搜索').length, 2);
  assert.ok(raw.some(line => line.text === '首页'));

  const original = Buffer.from(image);
  const view = verifiedAndroidVisualView({
    ...size, app: 'example.tabs', window: 'main', windowIdentity: 'surface', rotation: 0,
    controls: [], visualStatusBarHeight: 96, visualEditorInactive: true,
  }, 'frame', image);
  const device = { snapshot: async () => view, screenshot: assert.fail };
  const scan = await readScreenText(device, 'android:rapidocr', view, signal, undefined, recognizeRapidText);
  assert.deepEqual(scan.targets.map(line => line.text).sort(), ['搜索', '消息', '我的'].sort());
  const button = scan.targets.find(line => line.text === '搜索');
  assert.ok(Math.abs(button.x * size.width - 930) < 20);
  assert.ok(Math.abs(button.y * size.height - 144) < 15);
  assert.equal(scan.image, image);
  assert.deepEqual(await observationImage(device, view), original);
});
