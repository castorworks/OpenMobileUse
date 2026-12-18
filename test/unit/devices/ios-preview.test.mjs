import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import test from 'node:test';
import { iosPreview, mjpegFrames } from '../../../dist/service/devices/ios-preview.js';

const jpeg = Buffer.from('ffd80102030405ffd9', 'hex');
const header = (size) => Buffer.from('--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ' + size + '\r\n\r\n');
const part = Buffer.concat([header(jpeg.length), jpeg, Buffer.from('\r\n\r\n')]);

test('WDA multipart JPEG frames survive splits in the boundary, headers and image', async () => {
  const data = Buffer.concat([part, part]);
  const expected = Array(2).fill({ format: 'jpeg', data: jpeg });
  assert.deepEqual(await Array.fromAsync(mjpegFrames([data])), expected);
  assert.deepEqual(await Array.fromAsync(mjpegFrames(Array.from(data, byte => Buffer.from([byte])))), expected);
});

test('invalid, oversized and partial MJPEG frames cannot reach the viewer', async () => {
  for (const value of [
    Buffer.alloc(8193), header(0), header(16 * 1024 * 1024 + 1), part.subarray(0, -5),
    Buffer.concat([header(4), Buffer.alloc(4)]),
  ]) await assert.rejects(Array.fromAsync(mjpegFrames([value])), /INVALID_|INCOMPLETE_/);
});

async function fakeWda(t, bundle, closeFirst = false) {
  const connections = [];
  let streams = 0;
  const server = createServer((request, response) => {
    if (request.url === '/status') return response.end(JSON.stringify({
      value: { build: { productBundleIdentifier: bundle } },
    }));
    response.writeHead(200, {
      Server: 'WDA MJPEG Server', 'Content-Type': 'multipart/x-mixed-replace; boundary=--BoundaryString',
    });
    response.write(part);
    if (++streams === 1 && closeFirst) response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const connect = async (udid, port) => {
    connections.push([udid, port]);
    const socket = createConnection(server.address().port, '127.0.0.1');
    await once(socket, 'connect');
    // usbmuxd unpipes its handshake parser before handing the socket over.
    return socket.pause();
  };
  return { connect, connections };
}

test('a WDA restart reconnects only to the selected iPhone and abort closes a pending read', async t => {
  const { connect, connections } = await fakeWda(t, process.env.OMU_WDA_BUNDLE_ID || 'com.castorworks.openmobileuse.wda', true);
  const cancel = new AbortController();
  const frames = iosPreview({ id: 'selected' }, cancel.signal, () => true, connect);
  for (let index = 0; index < 2; index++) assert.deepEqual((await frames.next()).value.data, jpeg);
  assert.deepEqual(connections, [
    ['selected', 8100], ['selected', 9100], ['selected', 8100], ['selected', 9100],
  ]);
  const pending = frames.next();
  cancel.abort(Error('CANCELLED'));
  await assert.rejects(pending, /CANCELLED/);
});

test('a viewer never starts an Appium session or subscribes to a different WDA', async t => {
  const { connect, connections } = await fakeWda(t, 'unrelated.runner');
  const cancel = new AbortController();
  const waiting = iosPreview({ id: 'selected' }, cancel.signal, () => false, connect).next();
  cancel.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(connections.length, 0);
  const frames = iosPreview({ id: 'selected' }, new AbortController().signal, () => true, connect);
  await assert.rejects(frames.next(), /WDA_UNAVAILABLE/);
  assert.deepEqual(connections, Array(3).fill(['selected', 8100]));
});

test('cancelling a pending usbmuxd handshake does not wait for the driver timeout', { timeout: 1000 }, async () => {
  const cancel = new AbortController();
  const connect = () => new Promise(() => {});
  const pending = iosPreview({ id: 'selected' }, cancel.signal, () => true, connect).next();
  cancel.abort(Error('CANCELLED'));
  await assert.rejects(pending, /CANCELLED/);
});
