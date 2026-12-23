import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { videoSearchMatches } from '../../../dist/perception/ocr/video-search.js';
import { visualView } from '../../../dist/perception/capture.js';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

const view = {
  app: 'com.tencent.mm', window: '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI', windowIdentity: 'window-1',
  width: 1080, height: 2160, rotation: 0, controls: [], visualFallback: { fingerprint: 'frame' },
};
const query = '上海网约车清退原因';
const line = (text, confidence = 0.98) => ({ text, confidence, x: 0.5, y: 0.5 });

// Coloured blocks stand in for text. The mock reads the actual cropped pixels
// so selecting a fixed tab or reading the entire page cannot pass by call order.
function screenshot({ video = 200, marks = [video], top = 350, clipped = false, width = 1080 } = {}) {
  const rect = (x, y, w, h, fill) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2160">
    ${rect(0, 0, 1080, 2160, 'white')}
    ${rect(150, 150, 350, 40, 'red')}
    ${clipped ? rect(612, 150, 30, 40, 'black') : ''}
    ${rect(video + 24, top - 72, 72, 40, 'lime')}
    ${rect(484, top - 72, 72, 40, 'blue')}
    ${marks.map(x => rect(x, top, 120, 6, 'black')).join('')}
    ${rect(0, 600, 1080, 1000, 'lime')}
  </svg>`)).resize({ width }).removeAlpha().png().toBuffer();
}

function reader({ term = [line(query)], video = [line('视 频')] } = {}) {
  const reads = [];
  const recognize = async (png, { width, height }) => {
    const pixel = await sharp(png).extract({
      left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1,
    }).raw().toBuffer();
    const colour = pixel.toString('hex');
    reads.push(colour);
    return { ff0000: term, '00ff00': video, '0000ff': [line('综合')] }[colour] ?? [];
  };
  return { reads, recognize };
}

test('the active video tab follows the underline across the strip and screenshot resolutions', async () => {
  for (const [video, top, width] of [[28, 325, 1080], [200, 350, 720], [900, 376, 1080]]) {
    const { reads, recognize } = reader();
    const image = await screenshot({ video, top, width });
    assert.equal(await videoSearchMatches({ ...view, width, height: width * 2 }, image, query,
      AbortSignal.timeout(5000), recognize), true);
    assert.deepEqual(reads, ['00ff00', 'ff0000']);
  }
});

test('missing or ambiguous selection and an inactive video tab cannot prove a search', async () => {
  for (const marks of [[], [200, 460], [460]]) {
    const { reads, recognize } = reader();
    assert.equal(await videoSearchMatches(view, await screenshot({ marks }), query,
      AbortSignal.timeout(5000), recognize), false);
    assert.deepEqual(reads, marks.length === 1 ? ['0000ff'] : []);
  }
});

test('the query must be complete and both OCR crops must be unambiguous', async () => {
  const image = await screenshot();
  for (const options of [
    { term: [line(query.slice(0, -1))] }, { term: [line(query, 0.6)] },
    { term: [line(query), line('其他')] }, { video: [line('视频', 0.6)] }, { video: [] },
  ]) {
    assert.equal(await videoSearchMatches(view, image, query, AbortSignal.timeout(5000), reader(options).recognize), false);
  }
  const { reads, recognize } = reader();
  assert.equal(await videoSearchMatches(view, await screenshot({ clipped: true }), query,
    AbortSignal.timeout(5000), recognize), false);
  assert.deepEqual(reads, ['00ff00']);
});

test('unsupported windows, missing evidence and unavailable OCR fail closed', async () => {
  const image = await screenshot();
  const signal = AbortSignal.timeout(5000);
  const { reads, recognize } = reader();
  for (const patch of [
    { app: 'example.other' }, { window: '.LauncherUI' }, { windowIdentity: undefined },
    { visualFallback: undefined }, { rotation: 1 }, { height: 1600 },
  ]) {
    assert.equal(await videoSearchMatches({ ...view, ...patch }, image, query, signal, recognize), false);
  }
  assert.equal(await videoSearchMatches(view, undefined, query, signal, recognize), false);
  assert.equal(await videoSearchMatches(view, image, '', signal, recognize), false);
  assert.equal(await videoSearchMatches(view, Buffer.from('bad png'), query, signal, recognize), false);
  assert.deepEqual(reads, []);
  assert.equal(await videoSearchMatches(view, image, query, signal, async () => {
    throw Error('SCREEN_TEXT_UNAVAILABLE');
  }), false);
});

test('cancellation before reading or during OCR preserves the original abort reason', async () => {
  const image = await screenshot();
  const reason = Error('CANCELLED');
  await assert.rejects(videoSearchMatches(view, image, query, AbortSignal.abort(reason), assert.fail), e => e === reason);
  const controller = new AbortController();
  await assert.rejects(videoSearchMatches(view, image, query, controller.signal, async () => {
    controller.abort(reason);
    throw Error('SCREEN_TEXT_UNAVAILABLE');
  }), e => e === reason);
  const late = new AbortController();
  let reads = 0;
  await assert.rejects(videoSearchMatches(view, image, query, late.signal, async () => {
    if (++reads === 1) return [line('视频')];
    late.abort(reason);
    return [line(query)];
  }), e => e === reason);
});

test('a settling combined list can answer a video query from OCR without enforcing an app-specific tab', async () => {
  const all = await screenshot({ marks: [460] });
  const title = '视频：上海网约车清退原因解读';
  const reads = [], events = [], checks = [], states = [];
  const read = async (_image, size) => {
    reads.push([size.width, size.height]);
    return [{ ...line(query), y: .08 }, { ...line('综合'), y: .13 }, line(title)];
  };
  let seq = 0;
  const device = {
    async snapshot() {
      // Two transient stale observations precede the stable combined list.
      return visualView({ ...view }, String(Math.min(3, seq++)), all);
    },
    screenshot: assert.fail,
    perform: assert.fail,
  };
  const decide = async (messages, _tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    states.push(obs);
    assert.equal(states.length, 1);
    assert.equal(obs.videoSearch, undefined);
    const args = { observationId: obs.observationId, evidence: obs.screenText.find(t => t.text === title).ref,
      message: '综合页可见' + title };
    return { role: 'assistant', content: null, tool_calls: [
      { type: 'function', id: 'call1', function: { name: 'finish', arguments: JSON.stringify({ ...args, completion: 'complete' }) } },
    ] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user: '使用微信，搜索微信视频号的「' + query + '」内容' }],
    decide, AbortSignal.timeout(8000), async step => checks.push(step), (_, status) => events.push(status),
    () => true, undefined, false, undefined, read);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.answer, '综合页可见' + title);
  assert.equal(states.length, 1);
  assert.ok(reads.every(([width, height]) => width === view.width && height === view.height));
  assert.equal(events.filter(code => code === 'STALE_OBSERVATION').length, 2);
  assert.deepEqual(checks.map(c => c.action), ['checkScreenText']);
});
