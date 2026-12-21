import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { isImageTarget } from '../../../dist/perception/image/matching.js';
import { wechatNavigationTarget, wechatScreenLines } from '../../../dist/perception/ocr/wechat-navigation.js';

const home = '.ui.LauncherUI';
const recent = 'com.tencent.mm/com.tencent.mm.plugin.fts.ui.FTSMainUI';
const results = '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI';
const query = '本地测试';
const screen = { app: 'com.tencent.mm', windowIdentity: 'window-1', width: 1080, height: 2310,
  rotation: 0, visualFallback: { fingerprint: 'frame' }, controls: [] };

// Each synthetic word has distinctive ink, including a coloured centre
// that the mock recognizer can only read when given the right crop.
const words = ['微信', '发现', '最近在搜', query, '全部', '视 频', '推荐'];

test('both OCR regions retain a centred alert and report its viewport position', async () => {
  const image = await frame('<rect y="1120" width="1080" height="70" fill="black"/>');
  const signal = AbortSignal.timeout(5000);
  const lines = await wechatScreenLines(image, signal, async (png, { height }) => {
    const pixels = await sharp(png).resize({ width: 1, height, fit: 'fill' }).greyscale().raw().toBuffer();
    const first = pixels.indexOf(0), last = pixels.lastIndexOf(0);
    assert.ok(first > 0 && last < height - 1 && last - first >= 40);
    return [{ text: '请完成安全验证', confidence: .99, x: .5, y: (first + last) / (2 * height) }];
  });
  assert.equal(lines.length, 2);
  for (const line of lines) assert.ok(Math.abs(line.y - .5) < .004);
  await assert.rejects(wechatScreenLines(image, signal, async () => {
    throw Error('SCREEN_TEXT_UNAVAILABLE');
  }), /SCREEN_TEXT_UNAVAILABLE/);
});
const word = (x, y, index) => index === 5
  ? `<path transform="translate(${x} ${y})" stroke="rgb(112,32,32)" stroke-width="7" fill="none"
      d="M-36 -15h72M-36 15h72M-20 -15v30 M0 -15v30 M28 -15l-12 30"/>`
  : `<g transform="translate(${x} ${y})" fill="rgb(${32 + index * 16},32,32)">
  <rect x="-38" y="-18" width="76" height="36"/>
  <path fill="white" d="M-32 -12h6v24h-6z M15 -12h15v8h-15z M14 5h8v8h-8z"/>
</g>`;
function frame(content) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2310">
    <rect width="100%" height="100%" fill="white"/>${content}
  </svg>`)).removeAlpha().png().toBuffer();
}
function ocr(weak = '') {
  return async (png, { width, height }) => {
    const x = width === 900 ? .2 : .5;
    const pixel = await sharp(png).extract({ left: Math.floor(x * width), top: Math.floor(height / 2),
      width: 1, height: 1 }).raw().toBuffer();
    const text = words[(pixel[0] - 32) / 16];
    return text ? [{ text, confidence: text === weak ? .55 : .98, x, y: .5 }] : [];
  };
}
function target(window, png, term = query, recognize = ocr(), patch = {}) {
  return wechatNavigationTarget({ ...screen, window, ...patch }, png, term, AbortSignal.timeout(5000), recognize);
}
function check(hit, kind, label, x, y) {
  assert.equal(hit?.kind, kind);
  assert.equal(hit.label, label);
  assert.ok(Math.abs(hit.x * screen.width - x) < 4 && Math.abs(hit.y * screen.height - y) < 4);
  assert.ok(isImageTarget(hit.anchor));
}

test('the launcher requires a unique ring and handle as well as the WeChat navigation labels', async () => {
  const bar = word(135, 2275, 0) + word(675, 2275, 1);
  const lens = `<g fill="none" stroke="black" stroke-width="4">
    <circle cx="892" cy="163" r="19"/><path d="M906 177l11 11"/></g>`;
  const plus = `<g fill="none" stroke="black" stroke-width="4">
    <circle cx="1004" cy="166" r="25"/><path d="M990 166h28 M1004 152v28"/></g>`;
  check(await target(home, await frame(bar + lens + plus)), 'open', '搜索', 895, 166);
  for (const content of [lens, bar + plus, bar + lens + `<g transform="translate(-100 0)">${lens}</g>`])
    assert.equal(await target(home, await frame(content)), undefined);
});

test('only a unique, exact clock-marked history entry below 最近在搜 qualifies', async () => {
  const heading = word(139, 383, 2);
  const row = y => `<circle cx="64" cy="${y}" r="17" stroke="#aaa" stroke-width="2" fill="none"/>
    <path d="M64 ${y - 10}v10l7 7" stroke="#aaa" stroke-width="2"/>` + word(271, y, 3);
  const png = await frame(heading + row(471));
  check(await target(recent, png), 'recent', query, 271, 471);
  for (const term of [query.slice(0, -1), query + '词', ''])
    assert.equal(await target(recent, png, term), undefined);
  for (const content of [heading + word(271, 471, 3), word(139, 383, 6) + row(471), heading + row(471) + row(561)])
    assert.equal(await target(recent, await frame(content)), undefined);
  assert.equal(await target(recent, png, query, ocr(query)), undefined);
});

function tabs(positions, selected = 300) {
  return frame(word(373, 183, 3) + word(300, 326, 4) + word(530, 326, 6) +
    positions.map(x => word(x, 326, 5)).join('') + `<g transform="scale(1.3)">${word(630, 530, 5)}</g>` +
    (selected ? `<rect x="${selected - 70}" y="381" width="140" height="6"/>` : ''));
}

test('the video tab follows the scrolling strip and must be unique, inactive and on the exact results page', async () => {
  for (const x of [120, 807]) check(await target(results, await tabs([x])), 'videos', '视频', x, 326);
  for (const png of [await tabs([]), await tabs([120, 807]), await tabs([807], 807), await tabs([807], 0)])
    assert.equal(await target(results, png), undefined);
  const png = await tabs([807]);
  assert.equal(await target(results, png, query + '词'), undefined);
  assert.equal(await target(results, png, query, ocr('视 频')), undefined);
});

test('wrong windows, unsupported screens and OCR failures yield no target, while cancellation propagates', async () => {
  const png = await tabs([807]);
  for (const patch of [{ app: 'other' }, { rotation: 1 }, { windowIdentity: undefined },
    { visualFallback: undefined }, { window: '.Other' }, { width: 720 }])
    assert.equal(await target(results, png, query, ocr(), patch), undefined);
  assert.equal(await target(results, png, query, async () => { throw Error('SCREEN_TEXT_UNAVAILABLE'); }), undefined);
  const controller = new AbortController();
  const reason = Error('CANCELLED');
  await assert.rejects(wechatNavigationTarget({ ...screen, window: results }, png, query, controller.signal, async () => {
    controller.abort(reason);
    return [];
  }), error => error === reason);
});
