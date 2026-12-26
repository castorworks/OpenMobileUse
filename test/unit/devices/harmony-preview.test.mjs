import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Harmony } from '../../../dist/devices/harmony/driver.js';
import { readObservation, withObservationSignal } from '../../../dist/execution/observation.js';
import { NativeServiceDrivers } from '../../../dist/service/devices/drivers.js';
import { harmonyPreview } from '../../../dist/service/devices/harmony-preview.js';
import { hosPreview } from '../../../dist/service/devices/hos-preview.js';

const target = { id: 'phone', platform: 'harmony', available: true };

for (const operation of ['snapshot', 'screenshot']) test('Harmony cancels ' + operation + ' reads but cleans its remote file', async () => {
  const ctrl = new AbortController();
  const calls = [];
  const phone = new Harmony('offline', assert.fail, async (_, args, timeout, signal) => {
    calls.push(args.slice(3, 5));
    if (args[3] === 'rm') {
      assert.equal(signal, undefined);
      assert.equal(timeout, 2000);
      return '';
    }
    assert.equal(signal, ctrl.signal);
    ctrl.abort(Error('CANCELLED'));
    return args.at(-1);
  });
  await assert.rejects(readObservation(() => phone[operation](), ctrl.signal), /CANCELLED/);
  assert.deepEqual(calls, [['uitest', operation === 'snapshot' ? 'dumpLayout' : 'screenCap'], ['rm', '-f']]);
});

test('Harmony never cancels a dispatched gesture with an observation signal', async () => {
  const ctrl = new AbortController();
  const phone = new Harmony('offline', async (_, perform) => perform(), async (_, args, timeout, signal) => {
    assert.equal(signal, undefined);
    assert.deepEqual(args.slice(3), ['uitest', 'uiInput', 'keyEvent', 'Back']);
    ctrl.abort();
    return 'No Error';
  });
  await withObservationSignal(ctrl.signal, () => phone.back());
  assert.ok(ctrl.signal.aborted);
});
const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('Harmony previews run one readonly screenshot at a time and release on abort', async t => {
  const controller = new AbortController();
  const read = t.mock.method(Harmony.prototype, 'screenshot', async function(signal) {
    assert.equal(this.id, target.id);
    assert.equal(signal, controller.signal);
    await assert.rejects(this.dispatch(), /READ_ONLY_PREVIEW/);
    return data;
  });
  const close = t.mock.method(Harmony.prototype, 'close');
  const frames = new NativeServiceDrivers().preview(target, controller.signal, true);
  assert.deepEqual((await frames.next()).value, { format: 'png', data });
  const pending = frames.next();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('Harmony discards incomplete captures and frames returned after cancellation', async t => {
  const controller = new AbortController();
  const drivers = new NativeServiceDrivers();
  const read = t.mock.method(Harmony.prototype, 'screenshot', async () => data.subarray(0, -1));
  await assert.rejects(drivers.preview(target, controller.signal, true).next(), /INVALID_PNG/);
  read.mock.mockImplementation(async () => {
    controller.abort(Error('CANCELLED'));
    return data;
  });
  await assert.rejects(drivers.preview(target, controller.signal, true).next(), /CANCELLED/);
});

const headers = Buffer.from('000000016742c01e12340000000168cafe', 'hex');
const idr = Buffer.from('00000165b812', 'hex');
const delta = Buffer.from('00000001418021', 'hex');
const key = { format: 'h264', keyFrame: true, data: Buffer.concat([headers, idr]) };
function packet(bytes) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

function fixture(forwards = '[Empty]') {
  const started = Promise.withResolvers();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  child.stdin.once('finish', () => child.emit('close', 0));
  const commands = [];
  const tools = {
    hosToolchain: () => ({ executable: 'java', hdc: 'Dev Eco/hdc', args: ['-cp', 'sdk.jar', 'HosPreview.java'] }),
    run: async () => forwards,
    spawn(bin, args, options) {
      commands.push({ bin, args, options });
      started.resolve();
      return child;
    },
  };
  return { tools, commands, child, started: started.promise };
}

test('HOScrcpy decodes fragmented callbacks and stays live across idle periods without an input session',
  { timeout: 3000 }, async t => {
    const { tools, commands, child, started } = fixture('other tcp:54321 localabstract:scrcpy_grpc_socket [Forward]');
    const controller = new AbortController();
    const read = t.mock.method(Harmony.prototype, 'screenshot', async () => data);
    const preview = harmonyPreview(target, controller.signal, false, (id, signal) => hosPreview(id, signal, tools));
    const image = preview.next();
    await started;
    child.stdout.write(Buffer.alloc(4)); // SDK ready, screen still stationary
    assert.deepEqual((await image).value, { format: 'png', data });
    const first = preview.next();
    for (const byte of Buffer.concat([packet(delta), packet(headers), packet(idr)]))
      child.stdout.write(Buffer.of(byte));
    assert.deepEqual((await first).value, key);
    const next = preview.next();
    child.stdout.write(packet(delta));
    assert.deepEqual((await next).value, { format: 'h264', keyFrame: false, data: delta });
    assert.equal(read.mock.callCount(), 1);
    assert.equal(commands.length, 1);
    const [{ bin, args, options }] = commands;
    assert.equal(bin, 'java');
    assert.match(args[0], /^-Djava\.io\.tmpdir=.+omu-hos-/);
    const temp = args[0].slice('-Djava.io.tmpdir='.length);
    assert.ok(existsSync(temp));
    assert.deepEqual(args.slice(1, -1), ['-cp', 'sdk.jar', 'HosPreview.java', target.id, 'Dev Eco/hdc']);
    assert.ok(Number(args.at(-1)) >= 49152 && Number(args.at(-1)) <= 65535);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
    assert.equal(options.env.JAVA_TOOL_OPTIONS, undefined);
    assert.equal(options.env.OMU_API_TOKEN, undefined);
    const pending = preview.next();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.ok(child.stdin.writableEnded && child.stdout.destroyed);
    assert.equal(existsSync(temp), false);
  });

test('A broken SDK stream returns to images, and image-only viewers never request video', async t => {
  t.mock.method(Harmony.prototype, 'screenshot', async () => data);
  for (const mode of ['image-only', 'startup-error', 'invalid-packet', 'interrupted']) {
    const controller = new AbortController();
    const { tools, commands, child, started } = fixture();
    const preview = harmonyPreview(target, controller.signal, mode === 'image-only',
      (id, signal) => hosPreview(id, signal, tools));
    let current = preview.next();
    if (mode !== 'image-only') {
      await started;
      if (mode === 'startup-error') child.emit('error', Error('JAVA_UNAVAILABLE'));
      if (mode === 'invalid-packet') child.stdout.end(Buffer.alloc(4, 255));
      if (mode === 'interrupted') {
        child.stdout.end(packet(key.data));
        assert.deepEqual((await current).value, key);
        current = preview.next();
      }
    }
    assert.deepEqual((await current).value, { format: 'png', data });
    assert.equal(commands.length, mode === 'image-only' ? 0 : 1);
    await preview.return();
  }
});

test('A key frame overtakes a slow HDC capture and the late PNG cannot replace live video',
  { timeout: 3000 }, async t => {
    const image = Promise.withResolvers(), started = Promise.withResolvers();
    const { child, tools } = fixture();
    t.mock.method(Harmony.prototype, 'screenshot', async () => {
      started.resolve();
      return image.promise;
    });
    const preview = harmonyPreview(target, new AbortController().signal, false,
      (id, signal) => hosPreview(id, signal, tools));
    const first = preview.next();
    await started.promise;
    child.stdout.write(packet(key.data));
    assert.deepEqual((await first).value, key);
    image.resolve(data);
    child.stdout.write(packet(delta));
    assert.equal((await preview.next()).value.format, 'h264');
    await preview.return();
  });

test('An immediate resume waits for the previous video extension to stop', { timeout: 3000 }, async () => {
  const old = fixture(), next = fixture();
  const controller = new AbortController();
  const current = hosPreview(target.id, controller.signal, old.tools);
  const pending = current.next().catch(() => {});
  await old.started;
  controller.abort();
  const resume = hosPreview(target.id, new AbortController().signal, next.tools);
  next.child.stdout.end(packet(key.data));
  assert.deepEqual((await resume.next()).value, key);
  assert.ok(old.child.stdin.writableFinished);
  await pending;
  await resume.return();
});

test('Stopping during warmup closes the pending SDK read and releases the device', { timeout: 3000 }, async t => {
  t.mock.method(Harmony.prototype, 'screenshot', async () => data);
  const { tools, child } = fixture();
  const controller = new AbortController();
  const preview = harmonyPreview(target, controller.signal, false, (id, signal) => hosPreview(id, signal, tools));
  assert.deepEqual((await preview.next()).value, { format: 'png', data });
  const another = fixture();
  assert.equal((await hosPreview(target.id, controller.signal, another.tools).next()).done, true);
  assert.equal(another.commands.length, 0);
  await preview.return();
  assert.ok(child.stdin.writableFinished);
  const retry = hosPreview(target.id, controller.signal, another.tools);
  another.child.stdout.end(packet(key.data));
  assert.deepEqual((await retry.next()).value, key);
  await retry.return();
});

test('Another screen mirror, invalid target or missing optional SDK does not launch Java', async () => {
  const signal = new AbortController().signal;
  for (const remote of ['localabstract:scrcpy_grpc_socket', 'localabstract:uitest_socket', 'tcp:8012']) {
    const { tools, commands } = fixture('phone    tcp:53690 ' + remote + '    [Forward]\r\n');
    assert.equal((await hosPreview('phone', signal, tools).next()).done, true);
    assert.equal(commands.length, 0);
  }
  const { tools, commands } = fixture();
  for (const id of ['-t', '\n', 'a b', 'a;echo'])
    assert.equal((await hosPreview(id, signal, tools).next()).done, true);
  tools.hosToolchain = () => undefined;
  assert.equal((await hosPreview('phone', signal, tools).next()).done, true);
  assert.equal(commands.length, 0);
});

// Exercise the actual HOScrcpy control socket against a loopback test agent.
// All HDC and SDK launch operations are fakes, including on developer hosts
// with a running HDC server and an installed SDK.
function controlFixture(t, conflict) {
  const { child, tools, commands } = fixture();
  const opened = Promise.withResolvers(), closed = Promise.withResolvers(), cleaned = Promise.withResolvers();
  const events = new EventEmitter();
  const calls = [], requests = [];
  let video, agent, mapping, socket, active;
  const server = createServer(connection => {
    socket = connection;
    let data = '';
    socket.on('error', () => {});
    socket.on('data', chunk => {
      data += chunk;
      let request;
      try { request = JSON.parse(data); } catch { return; }
      data = '';
      requests.push(request);
      events.emit('request', request);
    });
  });
  const reply = value => socket.write(JSON.stringify({ result: value }));
  const launch = tools.spawn;
  tools.spawn = (bin, args, options) => {
    const dir = args[0].slice('-Djava.io.tmpdir='.length);
    const token = args.at(-1).replaceAll('-', '');
    video = 'libomu_' + token + '.z.so';
    agent = 'libomu_touch_' + token + '.z.so';
    writeFileSync(join(dir, 'touch.so'), 'private-agent');
    return launch(bin, args, options);
  };
  let started = false;
  tools.run = async (_hdc, args) => {
    if (args[0] === 'fport') return mapping || '[Empty]';
    assert.deepEqual(args.slice(0, 2), ['-t', target.id]);
    const command = args.slice(2).join(' ');
    calls.push(command);
    if (command.includes('ps -ef')) {
      const pid = (id, name) => 'shell  ' + id + '  1 /system/bin/uitest start-daemon singleness --extension-name ' + name;
      const control = mapping && conflict === 'pid-reused' ? pid(234, 'other.so') : pid(234, agent);
      return [pid(123, video), started && control, conflict === 'other-daemon' && pid(345, 'other.so')]
        .filter(Boolean).join('\n');
    }
    if (command.includes('start-daemon')) started = true;
    if (command.startsWith('fport tcp:')) {
      const who = ['other-map', 'pid-reused'].includes(conflict) ? 'other' : target.id;
      mapping = who + ' ' + args[3] + ' localabstract:uitest_socket [Forward]';
      server.listen(Number(args[3].slice(4)), '127.0.0.1');
      await once(server, 'listening');
      return 'Forwardport result:OK';
    }
    if (command.startsWith('shell rm -f')) cleaned.resolve();
    return '';
  };
  const controller = new AbortController();
  const preview = harmonyPreview(target, controller.signal, false,
    (id, signal, _, bind) => hosPreview(id, signal, tools, bind),
    send => {
      if (send) {
        active = send;
        opened.resolve(send);
      } else {
        active?.({ phase: 'cancel' });
        active = undefined;
        closed.resolve();
      }
    });
  t.after(async () => {
    controller.abort();
    await preview.return();
    socket?.destroy();
    server.close();
  });
  const frame = preview.next();
  child.stdout.write(packet(key.data));
  return {
    frame, preview, controller, events, calls, requests, commands, reply,
    opened: opened.promise, closed: closed.promise, cleaned: cleaned.promise,
    next: () => child.stdout.write(packet(delta)), fail: () => socket.destroy(),
  };
}

test('Authorized Harmony touch waits for the agent reply and maps portrait and landscape frames',
  { timeout: 5000 }, async t => {
    const f = controlFixture(t);
    const handshake = once(f.events, 'request');
    assert.deepEqual((await f.frame).value, key);
    const [size] = await handshake;
    assert.equal(size.params.api, 'Driver.getDisplaySize');
    assert.equal(await Promise.race([f.opened, Promise.resolve('waiting')]), 'waiting');
    f.reply({ x: 1080, y: 2400 });
    const send = await f.opened;
    const event = { phase: 'down', width: 540, height: 1200, x: 0, y: 1 };
    assert.throws(() => send({ ...event, phase: 'move' }), /INVALID_STEP/);
    assert.throws(() => send({ ...event, x: Infinity }), /INVALID_STEP/);
    assert.throws(() => send({ ...event, width: 1200 }), /STALE_OBSERVATION/);
    const down = once(f.events, 'request');
    send(event);
    assert.throws(() => send(event), /INVALID_STEP/);
    send({ ...event, phase: 'move', x: 0.25 });
    send({ ...event, phase: 'move', x: 0.5 });
    send({ ...event, phase: 'up', x: 1 });
    assert.deepEqual((await down)[0].params, { api: 'touchDown', args: { x: 0, y: 2399 } });
    const move = once(f.events, 'request');
    f.reply(true);
    assert.deepEqual((await move)[0].params, { api: 'touchMove', args: { x: 540, y: 2399 } });
    const up = once(f.events, 'request');
    f.reply(true);
    assert.deepEqual((await up)[0].params, { api: 'touchUp', args: { x: 1079, y: 2399 } });
    f.reply(true);
    const next = once(f.events, 'request');
    send({ ...event, width: 1200, height: 540, x: 1 });
    assert.deepEqual((await next)[0].params, { api: 'touchDown', args: { x: 2399, y: 1079 } });
    const release = once(f.events, 'request');
    f.controller.abort();
    await f.closed;
    assert.throws(() => send(event), /NATIVE_TOUCH_UNAVAILABLE/);
    assert.deepEqual((await release)[0].params, { api: 'touchUp', args: { x: 2399, y: 1079 } });
    await f.preview.return();
    assert.equal(f.requests.filter(req => req.params.api === 'touchUp').length, 2);
    assert.ok(f.calls.includes('shell kill -9 234'));
    assert.ok(f.calls.some(cmd => /^fport rm tcp:\d+ localabstract:uitest_socket$/.test(cmd)));
    assert.equal(f.calls.some(cmd => cmd.includes('agent.so') || cmd.includes('kill -9 123')), false);
  });

test('A failed Harmony agent or a contested daemon/forward leaves video available', { timeout: 5000 }, async t => {
  for (const conflict of ['other-daemon', 'other-map', 'pid-reused', 'disconnected']) {
    const f = controlFixture(t, conflict);
    const request = once(f.events, 'request');
    assert.deepEqual((await f.frame).value, key);
    if (conflict === 'disconnected') {
      await request;
      f.reply({ x: 1080, y: 2400 });
      const send = await f.opened;
      f.fail();
      await f.closed;
      assert.throws(() => send({}), /NATIVE_TOUCH_UNAVAILABLE/);
    } else if (conflict !== 'other-daemon') await f.cleaned;
    f.next();
    assert.equal((await f.preview.next()).value.format, 'h264');
    await f.preview.return();
    if (conflict === 'other-daemon') assert.ok(!f.calls.some(cmd => cmd.startsWith('file send')));
    if (conflict === 'other-map') assert.ok(!f.calls.some(cmd => cmd.startsWith('fport rm')));
    if (conflict === 'pid-reused') assert.ok(!f.calls.some(cmd => cmd.includes('kill')));
    assert.ok(!f.calls.some(cmd => cmd.includes('kill -9 345')));
  }
});
