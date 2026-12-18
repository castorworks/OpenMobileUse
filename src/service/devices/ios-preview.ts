import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { iosCapabilities } from '../../devices/ios/adapter.js';
import type { Target } from '../../devices/types.js';
import type { PreviewFrame } from './live-preview.js';

// Port numbers are on the selected phone. XCUITest may forward a default
// port on the host for a different iPhone, so never connect to that port.
async function usbSocket(udid: string, port: number, signal: AbortSignal): Promise<Socket> {
  if (process.platform !== 'darwin') throw Error('HOST_PLATFORM_UNSUPPORTED');
  signal.throwIfAborted();
  // appium-ios-device is bundled inside the installed XCUITest driver.
  const require = createRequire(createRequire(import.meta.url).resolve('appium-xcuitest-driver/package.json'));
  const { utilities } = require('appium-ios-device');
  const socket = createConnection({ path: '/var/run/usbmuxd', signal, timeout: 5000 });
  socket.once('timeout', () => socket.destroy());
  socket.on('error', () => socket.destroy());
  try {
    await once(socket, 'connect', { signal });
    return await utilities.connectPort(udid, port, socket);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function requestWda(connect: typeof usbSocket, udid: string, port: number, path: string, signal: AbortSignal) {
  // The signal closes the socket immediately, but the driver's handshake
  // promise may only reject at its own timeout. Never hold shutdown for it.
  const socket = await new Promise<Socket>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void connect(udid, port, signal).then(value => {
      if (signal.aborted) value.destroy();
      else resolve(value);
    }, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
  try {
    signal.throwIfAborted();
    return await new Promise<IncomingMessage>((resolve, reject) => {
      get({ path, port, signal, createConnection: () => socket }, resolve)
        .on('error', reject)
        // usbmuxd removes its handshake parser with unpipe(), pausing reads.
        .once('socket', connection => connection.resume());
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// WDA sends a multipart header and Content-Length for each JPEG. Neither
// headers nor image boundaries need to align with the USB read boundaries.
export async function* mjpegFrames(chunks: AsyncIterable<Buffer>): AsyncGenerator<PreviewFrame> {
  let pending: Buffer | undefined;
  let image: Buffer | undefined;
  let offset = 0;
  for await (const chunk of chunks) {
    let bytes = pending ? Buffer.concat([pending, chunk]) : chunk;
    pending = undefined;
    while (bytes.length) {
      if (!image) {
        const start = bytes.indexOf('--');
        const end = start < 0 ? -1 : bytes.indexOf('\r\n\r\n', start);
        if ((end < 0 ? bytes.length : end) > 8192) throw Error('INVALID_MJPEG');
        if (end < 0) {
          pending = bytes;
          break;
        }
        const header = bytes.toString('latin1', 0, end);
        const size = Number(/^Content-Length:[ \t]*(\d+)$/im.exec(header)?.[1]);
        if (!/^\s*--[^\r\n]+\r\n/.test(header) || !/^Content-Type:[ \t]*image\/jpeg$/im.test(header) ||
            !Number.isInteger(size) || size < 4 || size > 16 * 1024 * 1024) throw Error('INVALID_MJPEG');
        image = Buffer.allocUnsafe(size);
        offset = 0;
        bytes = bytes.subarray(end + 4);
      }
      const count = bytes.copy(image, offset);
      bytes = bytes.subarray(count);
      offset += count;
      if (offset === image.length) {
        if (image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(offset - 2) !== 0xffd9) throw Error('INVALID_JPEG');
        yield { format: 'jpeg', data: image };
        image = undefined;
      }
    }
  }
  if (image || pending?.toString('latin1').trim()) throw Error('INCOMPLETE_MJPEG');
}

// The ordinary capture or task launches WDA under the device lock. XCUITest
// normally leaves it running between sessions. A viewer only subscribes to
// the broadcaster and never starts, prolongs or replaces an Appium session.
export async function* iosPreview(
  target: Target, signal: AbortSignal, started: () => boolean, connect = usbSocket,
): AsyncGenerator<PreviewFrame> {
  signal.throwIfAborted();
  const deadline = Date.now() + 15_000;
  while (!started()) {
    if (Date.now() >= deadline) throw Error('WDA_UNAVAILABLE');
    await sleep(250, undefined, { signal });
  }
  const bundle = iosCapabilities('foreground', {})['appium:updatedWDABundleId'];
  for (let retry = 0; ; retry++) {
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const status = await requestWda(connect, target.id, 8100, '/status', timeout);
      let body = '';
      for await (const chunk of status) {
        body += chunk;
        if (body.length > 65536) throw Error('INVALID_WDA_STATUS');
      }
      if (status.statusCode !== 200 || JSON.parse(body)?.value?.build?.productBundleIdentifier !== bundle)
        throw Error('WDA_UNAVAILABLE');
      const stream = await requestWda(connect, target.id, 9100, '/', signal);
      try {
        if (stream.statusCode !== 200 || stream.headers.server !== 'WDA MJPEG Server' ||
            !stream.headers['content-type']?.startsWith('multipart/x-mixed-replace')) throw Error('INVALID_MJPEG');
        for await (const frame of mjpegFrames(stream)) {
          signal.throwIfAborted();
          retry = 0;
          yield frame;
        }
      } finally {
        stream.destroy();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (retry >= 2) throw error;
    }
    if (retry >= 2) throw Error('WDA_UNAVAILABLE');
    await sleep(350 * (retry + 1), undefined, { signal });
  }
}
