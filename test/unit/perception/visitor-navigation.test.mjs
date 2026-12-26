import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { verifiedAndroidVisualView, visualView } from '../../../dist/perception/capture.js';
import { visitorDiscovery } from '../../../dist/perception/ocr/navigation.js';
import { screenLines } from '../../../dist/perception/ocr/text.js';

const width = 480, height = 1024;
const signal = AbortSignal.timeout(15000);
const screen = { app: 'com.sina.weibo', window: '.VisitorMainTabActivity', windowIdentity: 'visitor',
  visualEditorInactive: true, controls: [], width, height, rotation: 0 };
async function frame(color, strip = '#ededed', extra = {}, binding = verifiedAndroidVisualView) {
  const png = await sharp({ create: { width, height, channels: 3, background: color } })
    .composite([{ top: height - 48, left: 0,
      input: { create: { width, height: 48, channels: 3, background: strip } } }]).png().toBuffer();
  return binding({ ...screen, ...extra }, color, png);
}
const recognize = labels => async () => [{ text: labels.shift(), x: .5, y: .5, confidence: .96 }];
const footer = () => recognize(['发现', '视频', '消息', '发现', '视频', '消息']);
test('the visitor search crop must contain a verified label, not just an orange background', async () => {
  const png = async background => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
  const screenView = { ...screen, visualFallback: { fingerprint: 'frame' } };
  const scan = (text, confidence = .94) => async (_image, size) => size.singleLine
    ? [{ text, confidence, x: .5, y: .5 }] : [];
  const image = await png('#ff9000');
  const [line] = await screenLines(screenView, image, signal, scan('搜 索'));
  assert.equal(line.text, '搜索');
  assert.equal(line.appearance, 'orangeHeader');
  const existing = async () => [{ text: '搜索', confidence: .92, x: .87, y: .075 }];
  assert.equal((await screenLines(screenView, image, signal, existing))[0].appearance, 'orangeHeader');
  const other = async () => [{ text: '搜索', confidence: .96, x: .87, y: .5 }];
  assert.equal((await screenLines(screenView, image, signal, other))[0].appearance, undefined);
  assert.ok(line.x > .85 && line.y < .10);
  for (const detect of [scan('猜你想搜'), scan('搜索', .62), scan('登录')])
    assert.deepEqual(await screenLines(screenView, image, signal, detect), []);
  assert.deepEqual(await screenLines(screenView, await png('black'), signal, scan('搜索')), []);
  assert.deepEqual(await screenLines({ ...screenView, app: 'example.other' }, image, signal, scan('搜索')), []);
});
test('a moving visitor timeline permits one explicitly rechecked Discovery tab tap', async () => {
  const first = await frame('orange'), second = await frame('blue'), latest = await frame('red');
  const actions = [];
  const device = { snapshot: async () => latest, perform: async (step, view) => {
    assert.equal(view, latest);
    actions.push(step);
  } };
  const target = await visitorDiscovery(device, first, second, signal, footer());
  assert.equal(target.text, '发现');
  await target.tap('test', () => {}, signal);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'tap');
  assert.ok(Math.abs(actions[0].point.x - .5) < .01 && actions[0].point.y > .94);
  await assert.rejects(target.tap('test', () => {}, signal), /STALE_OBSERVATION/);
});
test('a changed tab, window, editor, proof or neighbour cannot authorize a point', async () => {
  const first = await frame('orange'), second = await frame('blue'), changed = await frame('red', 'black');
  const device = { snapshot: async () => changed, perform: assert.fail };
  for (const other of [changed, await frame('red', undefined, { windowIdentity: 'other' }),
    await frame('blue', undefined, { visualEditorInactive: false }), await frame('red', undefined, {}, visualView)])
    assert.equal(await visitorDiscovery(device, first, other, signal, footer()), undefined);
  assert.equal(await visitorDiscovery(device, first, second, signal, recognize(['发现','视频','删除'])), undefined);
  const target = await visitorDiscovery(device, first, second, signal, footer());
  await assert.rejects(target.tap('test', () => {}, signal), /STALE_OBSERVATION/);
});
