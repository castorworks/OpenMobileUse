import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { recognitionImage } from '../../../dist/perception/image/status-bar.js';
import { observationImage, verifiedAndroidVisualView } from '../../../dist/perception/capture.js';
import { executeTextTarget } from '../../../dist/perception/ocr/text.js';
import { addIconHints, inspectFrame } from '../../../dist/ai/conversation/perception.js';
import { locateTarget } from '../../../dist/ai/conversation/locate.js';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';

const id = 'android:status';
const size = { width: 240, height: 480 };
const png = await sharp({ create: { ...size, channels: 3, background: 'navy' } }).png().toBuffer();
const base = { ...size, rotation: 0, app: 'example.feed', window: 'Main', controls: [], visualStatusBarHeight: 16 };
const view = () => verifiedAndroidVisualView({ ...base, windowIdentity: 'main', visualEditorInactive: true }, 'stable', png);
const device = { snapshot: async () => view(), isLocked: async () => false, screenshot: assert.fail, perform: assert.fail };
const signal = () => AbortSignal.timeout(5000);
const imageBytes = image => Buffer.from(image.url.split(',')[1], 'base64');
const line = (text, y) => ({ text, y, x: .25, confidence: .98 });
const time = line('09:41', .015);
const search = line('搜索', .034);

async function checkMask(image, rows) {
  const { info, data } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, size.width);
  assert.equal(info.height, size.height);
  const first = rows * size.width * 3;
  assert.ok(data.subarray(0, first).every(n => n === 255));
  assert.ok(data.subarray(first).equals((await sharp(png).raw().toBuffer()).subarray(first)));
}

test('only complete status bar rows are masked at the screenshot scale', async () => {
  await checkMask(await recognitionImage(base, png), 16);
  await checkMask(await recognitionImage({ ...base, width: 480, height: 960, visualStatusBarHeight: 35 }, png), 17);
  await checkMask(await recognitionImage({ ...base, width: 120, height: 240,
    visualStatusBarHeight: undefined, recognitionStatusBarHeight: 11 }, png), 22);
  for (const patch of [{ rotation: 90 }, { width: 480, height: 240 }, { recognitionStatusBarHeight: 0 },
    ...[undefined, 0, -1, .5, NaN, 60, 480].map(visualStatusBarHeight => ({ visualStatusBarHeight }))])
    assert.equal(await recognitionImage({ ...base, ...patch }, png), png);
  assert.equal(await recognitionImage(base, png, true), png);
  await checkMask(png, 0);
});

test('OCR, planner and IconLens share a masked frame and keep the first toolbar button', async () => {
  const before = view();
  let analyzed;
  const captured = await inspectFrame(device, id, before, signal(), {
    inspectScreen: true, sendImage: true,
    recognizeText: async image => {
      analyzed = image;
      return [time, line('搜索', .02), search];
    },
  });
  await checkMask(analyzed, 16);
  assert.equal(captured.ocrImage, png);
  assert.equal(captured.frame, png);
  assert.equal(await observationImage(device, before), png);
  assert.equal(captured.readable, true);
  assert.deepEqual([...captured.screenText.values()].map(l => l.text), ['搜索']);
  assert.equal(captured.screenText.get('v1').y, search.y);
  const sent = await sharp(imageBytes(captured.modelFrame)).raw().toBuffer();
  assert.ok(sent.subarray(0, 8 * size.width * 3).every(channel => channel > 245));
  assert.equal(captured.modelFrame.height, size.height);
  await addIconHints(captured, signal(), async image => {
    assert.equal(image, analyzed);
    return { iconStatus: 'ok', icons: [{ ...time, name: 'battery' }, { ...search, name: 'search' }] };
  });
  assert.deepEqual([...captured.matched.values()].map(icon => icon.label), ['search']);
  const taps = [];
  await executeTextTarget({ ...device, perform: async step => taps.push(step) }, id, view(), search.text,
    'tap', signal(), async image => {
      await checkMask(image, 16);
      return [search];
    }, captured.screenText.get('v1'));
  assert.deepEqual(taps, [{ kind: 'tap', point: { x: search.x, y: search.y } }]);
});

test('image-only inspection and the locator also mask the bar without sharing the original', async () => {
  const native = { ...base, visualStatusBarHeight: undefined, recognitionStatusBarHeight: 16 };
  const phone = { screenshot: async () => png, snapshot: async () => native };
  const captured = await inspectFrame(phone, id, native, signal(), {
    inspectScreen: true, sendImage: true, recognizeText: assert.fail,
  });
  assert.equal(captured.frame, png);
  await checkMask(captured.recognition, 16);
  let called = false;
  const turn = { readImage: async image => {
    called = true;
    assert.equal(image.url, captured.modelFrame.url);
    return JSON.stringify({ x: .7, y: .01 });
  } };
  assert.equal(await locateTarget(turn, 'Search', png, native, new Map()), undefined);
  assert.ok(called);
});

test('masking cannot discard a security prompt or make a blocked screen available', async () => {
  await assert.rejects(inspectFrame(device, id, view(), signal(), {
    inspectScreen: true, sendImage: true, recognizeText: async () => [line('请输入验证码', .01), search],
  }), /SENSITIVE_OR_BLOCKED_SCREEN/);
  await assert.rejects(inspectFrame(device, id, { ...view(), controls: [{ secret: true }] }, signal(), {
    inspectScreen: true, sendImage: true, recognizeText: assert.fail, includeStatusBar: true,
  }), /SENSITIVE_OR_BLOCKED_SCREEN/);
});

test('an explicit status request reads and verifies the clock without enabling a status bar tap', async () => {
  const scans = [], steps = [];
  const read = async image => { scans.push(image); return [time]; };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    const [reading] = obs.screenText;
    assert.equal(reading.text, time.text);
    assert.ok(!tools.find(t => t.function.name === 'tap')?.function.parameters.properties.target.enum.includes(reading.ref));
    const args = chatArguments('finish', obs.observationId, { evidence: reading.ref, message: time.text });
    return { role: 'assistant', content: null, tool_calls: [{ id: 'read', type: 'function',
      function: { name: 'finish', arguments: args } }] };
  };
  const result = await runConversation(device, id, 'android', [{ user: '现在几点？' }], decide,
    signal(), async step => steps.push(step), () => {}, () => true, undefined, false, undefined, read,
    { intent: { observeOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.answer, time.text);
  assert.equal(scans.length, 2);
  assert.ok(scans.every(image => image === png));
  assert.deepEqual(steps.map(step => step.action), ['checkScreenText']);
  await assert.rejects(executeTextTarget(device, id, view(), time.text, 'tap', signal(), read, time, true),
    /VISUAL_TARGET_UNCLEAR/);
  await assert.rejects(executeTextTarget(device, id, view(), time.text, 'check', signal(),
    async () => [line('09:42', .015)], time, true), /SCREEN_TEXT_NOT_UNIQUE_OR_MISSING/);
});
