import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { androidInputArgs } from '../../../dist/devices/android/adapter.js';
import { androidPreview } from '../../../dist/service/devices/android-preview.js';
import { ScrcpyClipboard } from '../../../dist/service/devices/android-clipboard.js';
import { androidTouchView } from '../../../dist/service/devices/android-touch.js';
import { scrcpyPackets, screenrecordPackets, videoFrames } from '../../../dist/service/devices/preview-h264.js';

const hex = value => Buffer.from(value, 'hex');

test('Android live input uses the primary display without waiting for a focused activity', () => {
  const view = androidTouchView('Display: mDisplayId=0\n DisplayFrames w=1080 h=2310 r=0', true);
  const point = { x: .055, y: .059 };
  assert.deepEqual(androidInputArgs({ kind: 'tap', point }, view), ['tap', '59', '136']);
  assert.deepEqual(androidInputArgs({ kind: 'longPress', point, duration: 800 }, view),
    ['swipe', '59', '136', '59', '136', '800']);
  assert.deepEqual(androidInputArgs({ kind: 'swipe', from: point, to: { x: 1, y: 1 }, duration: 275 }, view),
    ['swipe', '59', '136', '1079', '2309', '275']);
  assert.deepEqual(androidInputArgs({ kind: 'back' }), ['keyevent', 'KEYCODE_BACK']);
  assert.throws(() => androidTouchView('Display: mDisplayId=2\n DisplayFrames w=596 h=1280 r=0', true),
    /DISPLAY_GEOMETRY_UNAVAILABLE/);
});

test('Record touch coordinates on the device display even when scrcpy creates a virtual display first', () => {
  const encoder = '  Display: mDisplayId=2\n  DisplayFrames w=576 h=1280 r=0\n';
  const device = '  Display: mDisplayId=0 (organized)\n  mCurrentFocus=Window{ace u0 com.example/.Main}\n' +
    '  DisplayFrames w=2400 h=1080 r=ROTATION_90\n';
  for (const text of [encoder + device, device + encoder]) {
    const view = androidTouchView(text);
    assert.deepEqual([view.app, view.width, view.height, view.rotation], ['com.example', 2400, 1080, 90]);
  }
  assert.throws(() => androidTouchView(encoder), /TOUCH_RECORDING_UNAVAILABLE/);
});

const config = hex('000000016742c01e12340000000168cafe');
const idr = hex('00000165b812');
const slice = hex('000001654132');
const delta = hex('00000001418021');
const key = Buffer.concat([config, idr]);
const device = { platform: 'android', id: 'emulator-5556', available: true };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function packet(buffer, flags = 0) {
  const header = Buffer.alloc(12);
  header[0] = flags;
  header.writeUInt32BE(buffer.length, 8);
  return Buffer.concat([header, buffer]);
}

test('scrcpy rebuilds fragmented packets, skips deltas after rotation and repeats the latest SPS/PPS on IDRs', async () => {
  const rotated = hex('0000000167640032abcd0000000168cafe');
  const stream = Buffer.concat([
    packet(delta), packet(config, 0x80), packet(idr, 0x40), packet(delta), packet(idr),
    packet(rotated, 0x40), packet(delta), packet(idr, 0x20),
  ]);
  const frames = await Array.fromAsync(videoFrames(scrcpyPackets(Readable.from([...stream].map(byte => Buffer.of(byte))))));
  assert.deepEqual(frames.map(frame => frame.data), [key, delta, key, Buffer.concat([rotated, idr])]);
  assert.deepEqual(frames.map(frame => frame.keyFrame), [true, false, true, true]);
});

test('scrcpy rejects malformed or excessive packet lengths before decoding', async () => {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(0xffffffff, 8);
  for (const bytes of [header, Buffer.alloc(12), packet(key).subarray(0, 17), header.subarray(0, 7)]) {
    await assert.rejects(Array.fromAsync(scrcpyPackets(Readable.from([bytes]))), /VIDEO_PACKET/);
  }
});

test('Android screenrecord preserves multiple slices and handles three- and four-byte Annex B start codes', async () => {
  const bytes = Buffer.concat([key, slice, delta, idr]);
  for (let n = 1; n <= bytes.length; n++) {
    const stream = Readable.from([bytes.subarray(0, n), bytes.subarray(n)]);
    const frames = await Array.fromAsync(videoFrames(screenrecordPackets(stream)));
    assert.deepEqual(frames.map(frame => frame.data), [Buffer.concat([key, slice]), delta, key]);
  }
});

function setup(t, serverVersion) {
  const old = { ...process.env };
  const fixture = fileURLToPath(import.meta.url);
  process.env.OMU_SCRCPY_SERVER = serverVersion ? fixture : fixture + '.missing';
  process.env.OMU_SCRCPY_SERVER_VERSION = serverVersion || '';
  process.env.OMU_API_TOKEN = 'fake';
  t.after(() => {
    for (const name of ['OMU_SCRCPY_SERVER', 'OMU_SCRCPY_SERVER_VERSION', 'OMU_API_TOKEN']) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
  });
  const commands = [], children = [];
  const tools = {
    async exec(_binary, args, options) {
      commands.push({ args, options });
      return { stdout: args.includes('screencap') ? png : Buffer.alloc(0) };
    },
    spawn(_binary, args, options) {
      commands.push({ args, options });
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), signal: options.signal });
      options.signal.addEventListener('abort', () => child.stdout.destroy(), { once: true });
      children.push(child);
      return child;
    },
  };
  return { commands, children, tools, fixture };
}

test('Android starts an idle screenrecord without Appium, flushes a stationary frame and closes the pending read',
  { timeout: 2000 }, async t => {
    const { tools, commands, children } = setup(t);
    const preview = androidPreview(device, new AbortController().signal, false, tools);
    const frame = preview.next();
    await new Promise(resolve => setImmediate(resolve));
    children[0].stdout.write(key);
    assert.deepEqual((await frame).value, { format: 'h264', data: key, keyFrame: true });
    await preview.return();
    assert.equal(children[0].signal.aborted, true);
    assert.equal(children[0].stdout.destroyed, true);
    assert.deepEqual(commands[0].args.slice(0, 5), ['-s', device.id, 'exec-out', 'screenrecord', '--output-format=h264']);
    assert.equal(commands[0].args.at(-1), '-');
    assert.equal(commands[0].options.env.OMU_API_TOKEN, undefined);
    assert.equal(commands.length, 1);
  });

test('An unsupported encoder falls back to sequential PNGs and image-only mode skips all video processes', async t => {
  const { tools, children, commands } = setup(t);
  for (const stillOnly of [false, true]) {
    const launched = children.length;
    const signal = new AbortController();
    const preview = androidPreview(device, signal.signal, stillOnly, tools);
    const frame = preview.next();
    await new Promise(resolve => setImmediate(resolve));
    if (!stillOnly) children[0].stdout.end('Unknown option --output-format');
    assert.deepEqual((await frame).value, { format: 'png', data: png });
    assert.deepEqual((await preview.next()).value, { format: 'png', data: png });
    assert.equal(children.length - launched, stillOnly ? 0 : 1);
    assert.deepEqual(commands.at(-1).args, ['-s', device.id, 'exec-out', 'screencap', '-p']);
    signal.abort();
    await assert.rejects(preview.next(), { name: 'AbortError' });
  }
});

test('A directory can never be pushed as a server and cancellation stops a waiting encoder', { timeout: 2500 }, async t => {
  const { tools, commands, children } = setup(t, '5.1');
  process.env.OMU_SCRCPY_SERVER = fileURLToPath(new URL('.', import.meta.url));
  const started = Promise.withResolvers(), abort = new AbortController();
  const spawn = tools.spawn;
  tools.spawn = (...args) => {
    started.resolve();
    return spawn(...args);
  };
  const firstFrame = androidPreview(device, abort.signal, false, tools).next();
  await started.promise;
  abort.abort();
  await firstFrame.catch(error => assert.equal(error.name, 'AbortError'));
  assert.equal(children[0].signal.aborted, true);
  assert.equal(children[0].stdout.destroyed, true);
  assert.deepEqual(commands.map(command => command.args[3]), ['screenrecord']);
});

test('scrcpy uses a video-only socket, removes only its own forwarding and closes its launcher', { timeout: 4000 }, async t => {
  const { tools, children, commands, fixture } = setup(t, '4.0');
  const server = createServer(socket => socket.write(Buffer.concat([Buffer.of(0), packet(config, 0x40), packet(idr, 0x20)])));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const run = tools.exec;
  tools.exec = async (...args) => {
    const result = await run(...args);
    return args[1].includes('tcp:0') ? { stdout: Buffer.from(String(port)) } : result;
  };
  const preview = androidPreview(device, new AbortController().signal, false, tools);
  assert.deepEqual((await preview.next()).value, { format: 'h264', data: key, keyFrame: true });
  assert.ok(commands.some(command => command.args.includes('--remove')), 'listener removed while preview is live');
  await preview.return();
  const [push, forward, launch, remove, cleanup] = commands.map(command => command.args.slice(2));
  assert.deepEqual(push.slice(0, 2), ['push', fixture]);
  assert.match(forward[2], /^localabstract:scrcpy_[0-7][\da-f]{7}$/);
  assert.ok(launch.includes('scid=' + forward[2].slice(-8)));
  for (const option of ['control=false', 'audio=false', 'power_on=false', 'send_stream_meta=false']) {
    assert.ok(launch.includes(option));
  }
  assert.deepEqual(remove, ['forward', '--remove', 'tcp:' + port]);
  assert.deepEqual(cleanup, ['shell', 'rm', '-f', push[2]]);
  assert.equal(children[0].signal.aborted, true);
});

test('Cancellation during ADB forwarding still removes the allocated port without starting another capture', async t => {
  const { tools, commands, children } = setup(t, '3.2');
  const abort = new AbortController();
  const run = tools.exec;
  tools.exec = async (...args) => {
    const result = await run(...args);
    if (args[1].includes('tcp:0')) {
      abort.abort();
      return { stdout: Buffer.from('32123') };
    }
    return result;
  };
  await assert.rejects(androidPreview(device, abort.signal, false, tools).next(), { name: 'AbortError' });
  assert.equal(children.length, 0);
  assert.deepEqual(commands.map(item => item.args[2]), ['push', 'forward', 'forward', 'shell']);
  assert.deepEqual(commands[2].args.slice(2), ['forward', '--remove', 'tcp:32123']);
});

const touchPoint = { width: 720, height: 1280, x: 0, y: 1 };
const firstPicture = Buffer.concat([packet(config, 0x40), packet(idr, 0x20)]);

async function controlFixture(t) {
  const { tools, commands, children } = setup(t, '5.1');
  const sockets = [], bindings = [], clipboards = [], received = [];
  const connected = Promise.withResolvers();
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    sockets.push(socket);
    if (sockets.length === 1) socket.write(Buffer.of(0));
    else if (sockets.length === 2) {
      socket.on('data', bytes => received.push(bytes));
      connected.resolve(socket);
    } else {
      // A fresh, independent video-only session after control failure.
      socket.write(Buffer.concat([Buffer.of(0), firstPicture]));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const run = tools.exec;
  tools.exec = async (...args) => {
    const result = await run(...args);
    return args[1].includes('tcp:0') ? { stdout: Buffer.from(String(server.address().port)) } : result;
  };
  const abort = new AbortController();
  const preview = androidPreview(device, abort.signal, false, tools, (send, clipboard) => {
    bindings.push(send);
    clipboards.push(clipboard);
  });
  t.after(async () => {
    abort.abort();
    for (const socket of sockets) socket.destroy();
    server.close();
    await preview.return();
  });
  const first = preview.next();
  const control = await connected.promise;
  assert.deepEqual(bindings, [], 'the ADB handshake alone cannot authorize input');
  assert.equal(commands.some(command => command.args.includes('--remove')), false);
  return { commands, children, sockets, bindings, clipboards, received, abort, preview, first, control };
}

test('scrcpy 5.1 pairs video with a control channel and encodes native down, move and up',
  { timeout: 4000 }, async t => {
    const { commands, sockets, bindings, received, preview, first, control } = await controlFixture(t);
    sockets[0].write(firstPicture);
    assert.equal((await first).value.keyFrame, true);
    const launch = commands.find(command => command.args.includes('app_process')).args;
    for (const option of ['control=true', 'power_on=false', 'clipboard_autosync=false', 'audio=false',
      'stay_awake=false', 'show_touches=false', 'power_off_on_close=false']) assert.ok(launch.includes(option));
    const [send] = bindings;
    assert.throws(() => send({ ...touchPoint, phase: 'move' }), /INVALID_STEP/);
    assert.throws(() => send({ ...touchPoint, phase: 'down', x: NaN }), /INVALID_STEP/);
    assert.throws(() => send({ ...touchPoint, phase: 'down', height: 65536 }), /INVALID_STEP/);
    send({ ...touchPoint, phase: 'down' });
    assert.throws(() => send({ ...touchPoint, phase: 'down' }), /INVALID_STEP/);
    send({ ...touchPoint, phase: 'move', x: 0.5, y: 0.5 });
    send({ ...touchPoint, phase: 'up', x: 1, y: 0 });
    const closed = once(control, 'end');
    await preview.return();
    await closed;
    assert.deepEqual(bindings, [send, undefined]);
    assert.throws(() => send({ ...touchPoint, phase: 'down' }), /NATIVE_TOUCH_UNAVAILABLE/);
    assert.deepEqual(Buffer.concat(received), hex(
      '0200fffffffffffffffe00000000000004ff02d00500ffff0000000000000000' +
      '0202fffffffffffffffe000001680000028002d00500ffff0000000000000000' +
      '0201fffffffffffffffe000002cf0000000002d0050000000000000000000000'));
  });

async function clipboardFixture(t) {
  const { sockets, first, clipboards, received, control, abort } = await controlFixture(t);
  sockets[0].write(firstPicture);
  await first;
  let offset = 0;
  async function read(size) {
    const start = offset;
    offset += size;
    while (Buffer.concat(received).length < offset) await once(control, 'data');
    return Buffer.concat(received).subarray(start, offset);
  }
  return { clipboard: clipboards[0], control, read, abort };
}

function phoneText(value) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(Buffer.byteLength(value), 1);
  return Buffer.concat([header, Buffer.from(value)]);
}

test('scrcpy types printable ASCII directly and sends complete Android editing key pairs without clipboard reads',
  { timeout: 4000 }, async t => {
    const { clipboard, read } = await clipboardFixture(t);
    for (const text of ['Abc !@#$%^~', ' ', 'x'.repeat(300)]) {
      await clipboard({ action: 'type', text });
      assert.deepEqual(await read(5 + text.length), Buffer.concat([Buffer.of(1), phoneText(text).subarray(1)]));
    }
    const codes = { Backspace: 67, Delete: 112, Enter: 66, ArrowLeft: 21, ArrowRight: 22,
      ArrowUp: 19, ArrowDown: 20, Home: 122, End: 123, SelectAll: 29 };
    for (const [key, code] of Object.entries(codes)) {
      await clipboard({ action: 'key', key });
      const pair = await read(28);
      for (const phase of [0, 1]) {
        const event = pair.subarray(phase * 14);
        assert.equal(event[0], 0);
        assert.equal(event[1], phase);
        assert.equal(event.readUInt32BE(2), code);
        assert.equal(event.readUInt32BE(6), 0);
        assert.equal(event.readUInt32BE(10), key === 'SelectAll' ? 0x1000 : 0);
      }
    }
  });

test('scrcpy rejects malformed input before writing and pastes the whole Unicode commit with one matching ACK',
  { timeout: 4000 }, async t => {
    const { clipboard, control, read } = await clipboardFixture(t);
    for (const key of ['Power', 'toString', 66, '']) {
      await assert.rejects(clipboard({ action: 'key', key }), /INVALID_STEP/);
    }
    for (const text of ['', 42, 'A\n', '\0', '\t', '\ud800', '文'.repeat(101), 'a'.repeat(301)]) {
      await assert.rejects(clipboard({ action: 'type', text }), /INVALID_INPUT_TEXT/);
    }
    const text = 'Hi📱' + '文'.repeat(98);
    assert.equal(Buffer.byteLength(text), 300);
    const sending = clipboard({ action: 'type', text });
    assert.deepEqual(await read(314), Buffer.concat([hex('09000000000000000101'), phoneText(text).subarray(1)]));
    control.write(hex('0100000000000000020100000000'));
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(clipboard({ action: 'key', key: 'Enter' }), /CLIPBOARD_UNAVAILABLE/);
    control.write(hex('00000001'));
    await sending;
  });

test('scrcpy waits for socket write completion on unacknowledged keys and rejects failures', async t => {
  const socket = new PassThrough(), channel = new ScrcpyClipboard(socket);
  t.after(() => { channel.close(); socket.destroy(); });
  let complete;
  socket.write = (_packet, callback) => { complete = callback; return false; };
  const key = { action: 'key', key: 'Backspace' };
  const first = channel.send(key);
  await assert.rejects(channel.send(key), /CLIPBOARD_UNAVAILABLE/);
  complete();
  await first;
  const second = channel.send({ action: 'type', text: 'a' });
  complete(Error('closed'));
  await assert.rejects(second, /CLIPBOARD_UNAVAILABLE/);
});

test('scrcpy copies UTF-8 on demand and waits for the matching SET + paste acknowledgement',
  { timeout: 4000 }, async t => {
    const { clipboard, control, read } = await clipboardFixture(t);
    const value = '  一行\n📱  ';
    const copied = clipboard({ action: 'copy' });
    await assert.rejects(clipboard({ action: 'paste', text: value }), /CLIPBOARD_UNAVAILABLE/);
    assert.deepEqual(await read(2), Buffer.of(8, 1));
    const reply = phoneText(value);
    control.write(reply.subarray(0, 3));
    await new Promise(resolve => setImmediate(resolve));
    control.write(reply.subarray(3, 8));
    await new Promise(resolve => setImmediate(resolve));
    control.write(reply.subarray(8));
    assert.equal(await copied, value);
    const pasted = clipboard({ action: 'paste', text: value });
    const expected = Buffer.concat([hex('09000000000000000101'), phoneText(value).subarray(1)]);
    assert.deepEqual(await read(expected.length), expected);
    control.write(Buffer.concat([phoneText('unrequested'), hex('0100000000000000090100000000')]));
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(clipboard({ action: 'copy' }), /CLIPBOARD_UNAVAILABLE/);
    control.write(hex('00000001'));
    assert.equal(await pasted, undefined);
  });

test('scrcpy rejects empty or excessive text and cancels an outstanding copy when the viewer closes',
  { timeout: 4000 }, async t => {
    const { clipboard, control, read, abort } = await clipboardFixture(t);
    await assert.rejects(clipboard({ action: 'paste', text: '' }), /CLIPBOARD_EMPTY/);
    await assert.rejects(clipboard({ action: 'paste', text: '文'.repeat(90000) }), /CLIPBOARD_TOO_LARGE/);
    const empty = clipboard({ action: 'copy' });
    assert.deepEqual(await read(2), Buffer.of(8, 1));
    control.write(phoneText(''));
    await assert.rejects(empty, /CLIPBOARD_EMPTY/);
    const pending = clipboard({ action: 'copy' });
    assert.deepEqual(await read(2), Buffer.of(8, 1));
    abort.abort();
    await assert.rejects(pending, /CLIPBOARD_UNAVAILABLE/);
    await assert.rejects(clipboard({ action: 'copy' }), /CLIPBOARD_UNAVAILABLE/);
  });

test('scrcpy bounds inbound clipboard lengths before reading the payload', { timeout: 4000 }, async t => {
  const { clipboard, control, read } = await clipboardFixture(t);
  const copy = clipboard({ action: 'copy' });
  assert.deepEqual(await read(2), Buffer.of(8, 1));
  control.write(hex('00ffffffff'));
  await assert.rejects(copy, /CLIPBOARD_TOO_LARGE/);
});

test('scrcpy recovers from a silent clipboard without ever using a delayed copy as the next result',
  { timeout: 5000 }, async t => {
    const { clipboard, control, read } = await clipboardFixture(t);
    const empty = clipboard({ action: 'copy' });
    assert.deepEqual(await read(2), Buffer.of(8, 1));
    await assert.rejects(empty, /CLIPBOARD_EMPTY/);
    const next = clipboard({ action: 'copy' });
    assert.deepEqual(await read(2), Buffer.of(8, 1));
    control.write(phoneText('potentially stale'));
    assert.deepEqual(await read(2), Buffer.of(8, 0), 'recheck without another key press');
    control.write(phoneText('current'));
    assert.equal(await next, 'current');
  });

test('Scrcpy cancels a held contact on geometry change and on viewer disconnect without a spurious tap',
  { timeout: 4000 }, async t => {
    const { sockets, bindings, received, abort, first, control } = await controlFixture(t);
    sockets[0].write(firstPicture);
    await first;
    const [send] = bindings;
    send({ ...touchPoint, phase: 'down' });
    assert.throws(() => send({ ...touchPoint, phase: 'move', width: 1280, height: 720 }), /STALE_OBSERVATION/);
    send({ ...touchPoint, phase: 'down' });
    send({ ...touchPoint, phase: 'move', x: 0.5, y: 0.5 });
    const closed = once(control, 'end');
    abort.abort();
    await closed;
    assert.deepEqual(bindings, [send, undefined]);
    const data = Buffer.concat(received);
    assert.equal(data.length, 5 * 32);
    assert.deepEqual([0, 1, 2, 3, 4].map(i => data[i * 32 + 1]), [0, 3, 0, 2, 3]);
    assert.deepEqual(data.subarray(-32), hex('0203fffffffffffffffe000001680000028002d0050000000000000000000000'));
  });

for (const connected of [false, true]) {
  test('scrcpy retries video only after control disconnects ' + (connected ? 'midstream' : 'before the first picture'),
    { timeout: 4000 }, async t => {
      const { sockets, bindings, children, commands, preview, first, control } = await controlFixture(t);
      if (connected) {
        sockets[0].write(firstPicture);
        assert.equal((await first).value.keyFrame, true);
        assert.equal(typeof bindings[0], 'function');
      }
      control.destroy();
      const frame = await (connected ? preview.next() : first);
      assert.equal(frame.value.keyFrame, true);
      assert.equal(bindings.at(-1), undefined);
      assert.equal(bindings.length, connected ? 2 : 1);
      if (connected) assert.throws(() => bindings[0]({ ...touchPoint, phase: 'down' }), /NATIVE_TOUCH_UNAVAILABLE/);
      assert.equal(children.length, 2);
      assert.equal(children[0].signal.aborted, true);
      assert.equal(sockets.length, 3);
      assert.equal(commands.filter(command => command.args.includes('control=false')).length, 1);
      await preview.return();
      assert.equal(children[1].signal.aborted, true);
    });
}
