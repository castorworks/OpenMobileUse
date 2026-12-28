import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeRapidText } from '../../../dist/perception/ocr/rapidocr.js';
import { uniqueTextTargets, withTextFallback } from '../../../dist/perception/ocr/text.js';

const frame = Buffer.from('frame');
const size = { width: 100, height: 50, singleLine: true };
const signal = new AbortController().signal;
const unavailable = () => { throw Error('SCREEN_TEXT_UNAVAILABLE'); };

test('RapidOCR keeps low-confidence duplicates and rejects malformed replies as a whole', () => {
  const row = ['搜索', .99, .5, .4];
  const lines = decodeRapidText(JSON.stringify([row, ['搜 索', .12, .5, .9]]));
  assert.deepEqual(lines[0], { text: '搜索', confidence: .99, x: .5, y: .4 });
  assert.equal(lines.length, 2);
  assert.deepEqual(uniqueTextTargets(lines), []);
  for (const bad of [null, {}, [3, .8, .1, .9], ['搜索', .8, .5], ['搜索', 1.01, .2, .3],
    ['搜索', .2, .3, null], ['搜索', .2, -.1, .6], ['搜索', .2, .5, 1.1]]) {
    assert.throws(() => decodeRapidText(JSON.stringify([row, bad])), /SCREEN_TEXT_UNAVAILABLE/);
  }
  assert.throws(() => decodeRapidText('{}'));
  assert.throws(() => decodeRapidText('[]\n[]'));
});

test('OCR prefers the first working engine and does not retry uncertain or empty results', async () => {
  const fail = () => assert.fail('unexpected fallback');
  const weak = [{ text: '搜索', confidence: .24, x: .4, y: .5 }];
  for (const result of [[], weak]) {
    const primary = async () => result;
    assert.equal(await withTextFallback(primary, fail)(frame, size, signal), result);
    const read = withTextFallback(unavailable, withTextFallback(primary, fail));
    assert.equal(await read(frame, size, signal), result);
  }
});

test('an unavailable runtime cools down and passes the same frame and crop mode to Tesseract', async () => {
  let attempts = 0;
  const result = [];
  const read = withTextFallback(() => { attempts++; unavailable(); }, async (png, crop, current) => {
    assert.equal(png, frame);
    assert.equal(crop, size);
    assert.equal(current, signal);
    return result;
  });
  assert.equal(await read(frame, size, signal), result);
  assert.equal(await read(frame, size, signal), result);
  assert.equal(attempts, 1);
});

test('cancellation and unrelated errors never start fallback OCR or disable the primary', async () => {
  const stop = new AbortController();
  let attempts = 0;
  const read = withTextFallback(async () => {
    if (++attempts === 1) {
      stop.abort(Error('CANCELLED'));
      unavailable();
    }
    throw Error('STALE_OBSERVATION');
  }, () => assert.fail('unexpected fallback'));
  await assert.rejects(read(frame, size, stop.signal), /CANCELLED/);
  await assert.rejects(read(frame, size, stop.signal), /CANCELLED/);
  await assert.rejects(read(frame, size, signal), /STALE_OBSERVATION/);
  assert.equal(attempts, 2);
});
