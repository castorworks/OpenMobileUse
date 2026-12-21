import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveTouch } from '../../desktop/main/workbench/live-touch.mjs';
import { createLiveDecoder } from '../../desktop/renderer/devices/live-decoder.mjs';

function fixture() {
  const sent = [], closed = new AbortController(), first = Promise.withResolvers();
  const touch = new LiveTouch({
    async json(path, { method, body }) {
      const route = ['type', 'key'].includes(body.action) ? 'keyboard' : body.action ? 'clipboard' : 'touch';
      assert.equal(path, '/api/devices/phone/preview/' + route);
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

test('Paste follows the click that focused the field and is dropped if that click failed', async () => {
  for (const reject of [false, true]) {
    const { send, first, sent, touch, closed } = fixture();
    const down = send('down', 0.5), up = send('up', 0.5);
    const paste = touch.enqueue({ action: 'paste', text: '你好' }, { checkText() {} });
    assert.equal(sent.length, 1);
    if (reject) {
      first.reject(Object.assign(Error('DEVICE_BUSY'), { status: 409 }));
      await Promise.all([assert.rejects(down, /DEVICE_BUSY/), up, assert.rejects(paste, /STALE_OBSERVATION/)]);
      assert.equal(sent.length, 1);
    } else {
      first.resolve({});
      await Promise.all([down, up, paste]);
      assert.deepEqual(sent.map(e => [e.sequence, e.phase ?? e.action]), [[1, 'down'], [2, 'up'], [3, 'paste']]);
    }
    assert.equal(closed.signal.aborted, false);
  }
});

test('Keyboard bursts merge adjacent text, preserve editing order and never submit after a failed write', async () => {
  for (const fail of [true, false]) {
    const { first, sent, touch } = fixture();
    const requests = [
      { action: 'type', text: 'a' }, { action: 'type', text: 'b' }, { action: 'type', text: 'c' },
      { action: 'type', text: '词' },
      { action: 'key', key: 'Backspace' }, { action: 'type', text: '中文' }, { action: 'key', key: 'Enter' },
    ].map(body => touch.enqueue(body, { checkText() {} }));
    if (fail) first.reject(Error('DEVICE_BUSY'));
    else first.resolve({});
    const results = await Promise.allSettled(requests);
    assert.ok(results.every(item => item.status === (fail ? 'rejected' : 'fulfilled')));
    assert.deepEqual(sent.map(e => e.key ?? e.text), fail ? ['a'] : ['a', 'bc', '词', 'Backspace', '中文', 'Enter']);
  }
});

test('Losing focus cancels an unsent contact without pressing the phone', async () => {
  const { send, first, sent } = fixture();
  const requests = [send('down', 0), send('up', 0), send('down', 0.25, 'b'),
    send('move', 0.7, 'b'), send('cancel', 0.7, 'b')];
  first.resolve({});
  await Promise.all(requests);
  assert.deepEqual(sent.map(e => e.gestureId), ['a', 'a']);
});

test('a burst of 25 taps behind one delayed reply preserves every down and up', async () => {
  const { send, first, sent, closed } = fixture();
  const ids = Array.from({ length: 25 }, (_, i) => String(i));
  const pending = ids.flatMap(id => [send('down', 0.5, id), send('up', 0.5, id)]);
  first.resolve({});
  await Promise.all(pending);
  assert.equal(closed.signal.aborted, false);
  assert.deepEqual(sent.map(e => [e.gestureId, e.phase]), ids.flatMap(id => [[id, 'down'], [id, 'up']]));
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
