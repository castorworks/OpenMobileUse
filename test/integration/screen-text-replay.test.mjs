import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { compileScript, executeRound } from '../../dist/automation/runner.js';
import { executeTextTarget, recognizePortableText } from '../../dist/perception/ocr/text.js';

const width = 600;
const height = 300;
const app = 'example.settings';
const identity = 'android:screen-text';
const view = { app, window: 'main', width, height, rotation: 0, controls: [] };
const image = () => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="100%" height="100%" fill="white"/>
  <text x="80" y="155" font-family="Arial, sans-serif" font-size="60">OPEN SETTINGS</text>
</svg>`)).png().toBuffer();

test('portable local OCR replays screen-text steps without a model', async () => {
  const png = await image();
  const taps = [];
  const device = {
    snapshot: async () => view,
    screenshot: async () => png,
    perform: async (step) => taps.push(step),
  };
  const recording = {
    platform: 'android',
    steps: ['checkScreenText', 'tapScreenText'].map((action) => ({
      action,
      text: 'OPEN SETTINGS',
      inApp: app,
    })),
  };
  const script = await compileScript(recording, 'android');
  const result = await executeRound(
    device, identity, { script, recognizeText: recognizePortableText }, AbortSignal.timeout(25_000),
  );
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(taps.length, 1);
  assert.equal(taps[0].kind, 'tap');
  assert.ok(taps[0].point.x > 0.4 && taps[0].point.x < 0.7);
  assert.ok(taps[0].point.y > 0.35 && taps[0].point.y < 0.55);
});

test('screen text must still be unique across all OCR lines before dispatching', async () => {
  const png = await image();
  const device = {
    snapshot: async () => view,
    screenshot: async () => png,
    perform: async () => assert.fail('ambiguous text must never dispatch a tap'),
  };
  const recognize = async () => [
    { text: '开 启', confidence: 0.95, x: 0.2, y: 0.3 },
    { text: '开启', confidence: 0.4, x: 0.5, y: 0.6 },
  ];
  await assert.rejects(
    executeTextTarget(device, identity, view, '开启', 'tap', AbortSignal.timeout(5000), recognize),
    { message: 'SCREEN_TEXT_NOT_UNIQUE_OR_MISSING' },
  );
});

test('local OCR splits an adjoining white field and a coloured button into separate targets', async () => {
  const png = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300">
    <rect width="100%" height="100%" fill="#eeeeee"/>
    <rect x="30" y="100" width="360" height="66" rx="6" fill="white"/>
    <rect x="425" y="100" width="150" height="66" rx="6" fill="#07c160"/>
    <g font-family="Arial, sans-serif" font-size="32">
      <text x="56" y="145">Hello</text>
      <text x="450" y="145" fill="white">SEND</text>
    </g>
  </svg>`)).png().toBuffer();
  const lines = await recognizePortableText(png, { width, height }, AbortSignal.timeout(15_000));
  assert.ok(lines.some(l => l.text === 'Hello' && l.x < .66 && l.confidence >= .5), JSON.stringify(lines));
  assert.ok(lines.some(l => l.text === 'SEND' && l.x > .7 && l.confidence >= .5), JSON.stringify(lines));
});
