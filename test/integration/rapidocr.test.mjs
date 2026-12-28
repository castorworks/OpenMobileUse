import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';
import sharp from 'sharp';
import { rapidOcrAvailable, recognizeRapidText, stopRapidOcr } from '../../dist/perception/ocr/rapidocr.js';
import { executeTextTarget, matchesInputCrop, readScreenText } from '../../dist/perception/ocr/text.js';
import { chatArguments } from '../helpers/chat-call.mjs';
import { runConversation } from '../helpers/intent.mjs';

const skip = !rapidOcrAvailable() && process.env.OMU_REQUIRE_RAPIDOCR !== '1'
  ? 'Bundled RapidOCR is not installed' : false;
const identity = 'android:rapidocr';
const view = { app: 'example.tabs', window: 'main', width: 1080, height: 2400, rotation: 0, controls: [] };
after(stopRapidOcr);

// A grayscale PNG rendered from a white 1080×96 SVG using sharp. Each label
// uses Microsoft YaHei at 40px, text-anchor="middle", x=120+270*i, y=62.
// Keep the pixels identical even on CI machines without a Chinese font.
const labels = ['首页', '搜索', '消息', '我的'];
const strip = new URL('../fixtures/ocr-navigation.png', import.meta.url);
const search = { left: 300, top: 0, width: 180, height: 96 };
async function screenshot(duplicate = false) {
  const input = await readFile(strip);
  const layers = [{ input, left: 0, top: 2242 }];
  if (duplicate) {
    const title = await sharp(input).extract(search).png().toBuffer();
    layers.push({ input: title, left: 450, top: 120 });
  }
  return sharp({ create: { width: view.width, height: view.height, channels: 3, background: 'white' } })
    .composite(layers).png().toBuffer();
}

test('RapidOCR locates individual Chinese tabs and refuses a newly duplicated tap target', { skip }, async () => {
  let image = await screenshot();
  const taps = [];
  const device = {
    snapshot: async () => view,
    screenshot: async () => image,
    perform: async step => taps.push(step),
  };
  const signal = AbortSignal.timeout(30_000);
  const { targets } = await readScreenText(device, identity, view, signal, undefined, recognizeRapidText);
  if (process.platform === 'win32' && process.env.OMU_DISABLE_RAPIDOCR !== '1') {
    const actual = await readScreenText(device, identity, view, signal);
    assert.deepEqual(actual.targets, targets);
  }
  for (const [i, text] of labels.entries()) {
    const hit = targets.find(line => line.text === text);
    assert.ok(hit, JSON.stringify(targets));
    assert.ok(Math.abs(hit.x * view.width - (120 + 270 * i)) < 40);
    assert.ok(Math.abs(hit.y * view.height - 2290) < 20);
  }
  const hit = targets.find(line => line.text === '搜索');
  const tap = () => executeTextTarget(device, identity, view, '搜索', 'tap', signal, recognizeRapidText, hit);
  await tap();
  assert.equal(taps.length, 1);
  assert.equal(taps[0].kind, 'tap');
  assert.ok(Math.abs(taps[0].point.x - hit.x) <= .01 && Math.abs(taps[0].point.y - hit.y) <= .01);

  image = await screenshot(true);
  const lines = await recognizeRapidText(image, view, signal);
  assert.equal(lines.filter(line => line.text === '搜索').length, 2);
  await assert.rejects(tap(), { message: 'SCREEN_TEXT_NOT_UNIQUE_OR_MISSING' });
  assert.equal(taps.length, 1);
});

test('RapidOCR confirms only the text inside the focused search field', { skip }, async () => {
  const image = await screenshot();
  const field = {
    editable: true, focused: true,
    bounds: { x: search.left, y: 2242, width: search.width, height: search.height },
  };
  const signal = AbortSignal.timeout(30_000);
  const matches = text => matchesInputCrop({ screenshot: async () => image }, { ...view, controls: [field] },
    field, text, signal, recognizeRapidText);
  assert.equal(await matches('搜索'), true);
  assert.equal(await matches('消息'), false);
});

test('chat can open a Chinese tab using local OCR and verify the new native field without model images', { skip }, async () => {
  const image = await screenshot();
  const field = {
    id: 'query', role: 'EditText', labels: ['搜索框'], enabled: true, editable: true, focused: true, secret: false,
    bounds: { x: 100, y: 120, width: 750, height: 100 },
  };
  const taps = [], records = [];
  const device = {
    snapshot: async () => taps.length ? { ...view, window: 'search', controls: [field] } : view,
    screenshot: async () => image,
    perform: async step => taps.push(step),
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    assert.ok(messages.every(message => !Array.isArray(message.content)));
    const obs = JSON.parse(messages.findLast(message => message.role === 'user').content);
    const editor = obs.controls.find(c => c.editable);
    const [name, args] = editor ? ['finish', { evidence: editor.ref, message: '已打开搜索框。' }]
      : ['tap', { target: obs.screenText.find(line => line.text === '搜索').ref }];
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: obs.observationId, function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] };
  };
  const result = await runConversation(device, identity, 'android', [{ user: '点击底部的搜索，打开搜索框' }], decide,
    AbortSignal.timeout(30_000), async step => records.push(step), () => {}, () => true, undefined, false,
    undefined, recognizeRapidText);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(taps.length, 1);
  assert.ok(Math.abs(taps[0].point.x * view.width - 390) < 40);
  assert.deepEqual(records.map(step => step.action), ['tapScreenText', 'check']);
  assert.equal(records[0].text, '搜索');
});
