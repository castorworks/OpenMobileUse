import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { addIconHints, inspectFrame } from '../../../dist/ai/conversation/perception.js';
import { isVerifiedAndroidFrame, verifiedAndroidVisualView, visualView } from '../../../dist/perception/capture.js';

const size = { width: 240, height: 480 };
const png = await sharp({ create: { ...size, channels: 3, background: 'navy' } }).png().toBuffer();
const base = {
  ...size, app: 'example.media', window: 'Grid', windowIdentity: 'app-surface', rotation: 0, controls: [],
  visualStatusBarHeight: 16, visualEditorInactive: true,
  visualMotion: { left: .03, right: .48, top: .15, bottom: .47 },
};
const phone = { snapshot: assert.fail, screenshot: assert.fail };
const frame = () => verifiedAndroidVisualView({ ...base }, 'current', png);
const inspect = (view, recognizeText, options = {}) =>
  inspectFrame(phone, 'android:fixture', view, AbortSignal.timeout(5000), {
    inspectScreen: true, sendImage: true, allowDynamicRead: true, singleFrame: true, recognizeText, ...options,
  });
const line = { text: 'First clip', x: .2147, y: .3253, confidence: .95 };

test('one protected Android frame supplies OCR, planner and icon targets inside a playing preview', async () => {
  const view = frame();
  const inputs = [];
  const captured = await inspect(view, async image => {
    inputs.push(image);
    return [line, { ...line, text: 'Clock', y: .01 }];
  });
  assert.deepEqual(inputs, [captured.recognition]);
  assert.equal(captured.ocrView, view);
  assert.equal(captured.ocrImage, png);
  assert.equal(captured.frame, png);
  assert.equal(captured.singleFrame, true);
  assert.equal(captured.dynamicRead, false);
  assert.deepEqual([...captured.screenText.values()], [{ text: line.text, x: line.x, y: line.y }]);
  const sent = Buffer.from(captured.modelFrame.url.split(',')[1], 'base64');
  const pixels = await sharp(sent).raw().toBuffer();
  assert.ok(pixels.subarray(0, 8 * size.width * 3).every(v => v > 245));
  assert.ok(pixels[32 * size.width * 3] < 10);
  await addIconHints(captured, AbortSignal.timeout(5000), async image => {
    assert.equal(image, inputs[0]);
    return { iconStatus: 'ok', icons: [{ ...line, name: 'play' }, { ...line, name: 'clock', y: .01 }] };
  });
  assert.deepEqual([...captured.matched.values()].map(item => item.label), ['play']);
});

test('empty or unavailable OCR still offers the frame only to an authorized image model', async () => {
  for (const recognize of [async () => [], async () => { throw Error('SCREEN_TEXT_UNAVAILABLE'); }]) {
    const captured = await inspect(frame(), recognize, { preferText: true });
    assert.equal(captured.screenText.size, 0);
    assert.equal(captured.frame, png);
    assert.ok(captured.modelFrame?.url);
    const local = await inspect(frame(), recognize, { sendImage: false });
    assert.equal(local.ocrImage, png);
    assert.equal(local.frame, undefined);
    assert.equal(local.modelFrame, undefined);
  }
});

test('caption words do not classify the page or make duplicate text tappable', async () => {
  const caption = ['Token', 'Token使用量介绍', '#AI #Token', 'Token'].map((text, i) =>
    ({ ...line, text, y: .3 + i / 10 }));
  const observed = await inspect(frame(), async () => [...caption, { ...line, confidence: .2 }]);
  assert.equal(observed.screenText.size, 2);
  assert.deepEqual(observed.repeatedText.map(l => l.text), ['Token', 'Token']);
});

test('the original observation owns the frame and a serialized copy cannot claim it', async () => {
  const view = verifiedAndroidVisualView({ ...base }, 'original', png);
  assert.ok(isVerifiedAndroidFrame(view));
  const clone = structuredClone(view);
  visualView(view, 'replacement', png);
  for (const untrusted of [clone, view]) {
    assert.equal(isVerifiedAndroidFrame(untrusted), false);
    await assert.rejects(inspect(untrusted, assert.fail), /STALE_OBSERVATION/);
  }
});
