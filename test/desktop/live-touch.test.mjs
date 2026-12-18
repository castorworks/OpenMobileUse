import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveTouch } from '../../desktop/main/workbench/live-touch.mjs';
import { createLiveDecoder } from '../../desktop/renderer/devices/live-decoder.mjs';

function fixture() {
  const sent = [], closed = new AbortController(), first = Promise.withResolvers();
  const touch = new LiveTouch({
    async json(path, { method, body }) {
      assert.equal(path, '/api/devices/phone/preview/touch');
      assert.equal(method, 'POST');
      sent.push(body);
      return sent.length === 1 ? first.promise : {};
    },
  }, 'phone', closed.signal, () => closed.abort());
  touch.enabled = true;
  const send = (phase, x, gestureId = 'a') => touch.push({ id: 'private', width: 360, height: 800, frame: 19 },
    { gestureId, phase, x, y: 0.25, id: 'spoof', sequence: 99 });
  return { send, first, sent, closed, touch };
}

test('Slow input transport keeps the latest movement and preserves contact boundaries in order', async () => {
  const { send, first, sent } = fixture();
  const responses = [send('down', 0), send('move', 0.25), send('move', 0.4), send('move', 0.5),
    send('up', 0.6), send('down', 0.8, 'b'), send('up', 0.8, 'b')];
  assert.equal(sent.length, 1);
  first.resolve({});
  await Promise.all(responses);
  assert.deepEqual(sent.map(e => [e.sequence, e.phase, e.x]), [
    [1, 'down', 0], [2, 'move', 0.5], [3, 'up', 0.6], [4, 'down', 0.8], [5, 'up', 0.8],
  ]);
  assert.ok(sent.every(e => e.id === 'private' && e.frame === 19));
});

test('Losing focus cancels an unsent contact without pressing the phone', async () => {
  const { send, first, sent } = fixture();
  const requests = [send('down', 0), send('up', 0), send('down', 0.25, 'b'),
    send('move', 0.7, 'b'), send('cancel', 0.7, 'b')];
  first.resolve({});
  await Promise.all(requests);
  assert.deepEqual(sent.map(e => e.gestureId), ['a', 'a']);
});

test('A lost DOWN response aborts the stream and is never retried', async () => {
  const { send, first, sent, closed } = fixture();
  const requests = [send('down', 0), send('move', 0.8), send('up', 0.9)];
  first.reject(Error('API_TIMEOUT'));
  const results = await Promise.allSettled(requests);
  assert.equal(results[0].reason.message, 'API_TIMEOUT');
  assert.ok(closed.signal.aborted);
  assert.equal(sent.length, 1);
});

test('An encoder change discards unsent touches even if the socket is immediately replaced', async () => {
  const { send, first, sent, touch } = fixture();
  const results = Promise.allSettled([send('down', 0), send('up', 0), send('down', 1, 'b')]);
  touch.enabled = false;
  touch.enabled = true;
  first.resolve({});
  const [, up, next] = await results;
  assert.equal(up.reason.message, 'NATIVE_TOUCH_UNAVAILABLE');
  assert.equal(next.reason.message, 'NATIVE_TOUCH_UNAVAILABLE');
  assert.equal(sent.length, 1);
});

test('A short decoder burst backpressures IPC without tearing down input or dropping deltas', async t => {
  let video;
  const chunks = [];
  class Decoder extends EventTarget {
    decodeQueueSize = 4;
    constructor() { super(); video = this; }
    configure() {}
    decode(chunk) { chunks.push(chunk); }
    close() {}
  }
  const names = ['VideoDecoder', 'EncodedVideoChunk'];
  const previous = names.map(name => globalThis[name]);
  t.after(() => names.forEach((name, i) => {
    if (previous[i]) globalThis[name] = previous[i];
    else delete globalThis[name];
  }));
  globalThis.VideoDecoder = Decoder;
  globalThis.EncodedVideoChunk = class { constructor(opts) { Object.assign(this, opts); } };
  const decoder = createLiveDecoder({ getContext() { return {}; } }, () => {}, () => assert.fail('fallback'));
  const key = { format: 'h264', keyFrame: true, data: Uint8Array.of(0, 0, 1, 103, 100, 0, 40) };
  const first = decoder.decode(key);
  assert.equal(chunks.length, 0);
  video.decodeQueueSize = 2;
  video.dispatchEvent(new Event('dequeue'));
  await first;
  await decoder.decode({ ...key, keyFrame: false });
  assert.deepEqual(chunks.map(c => c.timestamp), [1, 2]);
  video.decodeQueueSize = 4;
  const last = decoder.decode(key);
  decoder.close();
  await last;
  assert.equal(chunks.length, 2);
});
