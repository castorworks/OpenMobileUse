import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { androidRecording } from '../../../dist/service/devices/android-recording.js';

const target = { id: 'emulator-5554', platform: 'android', available: true };
const env = {
  OMU_SCRCPY_SERVER: fileURLToPath(import.meta.url), OMU_SCRCPY_SERVER_VERSION: '5.1',
  OMU_API_TOKEN: 'fake', ADB_SERVER_SOCKET: 'tcp:localhost:5037',
};
const config = Buffer.from('000000016742c01e12340000000168cafe', 'hex');
const key = Buffer.from('00000165b812', 'hex');
const aac = Buffer.of(0x11, 0x90);
const videoHeader = Buffer.from('6832363480000000000002d000000500', 'hex'); // h264, session 720x1280

function packet(data, flags, ptsUs = 0) {
  const fields = Buffer.alloc(12);
  fields.writeBigUInt64BE(BigInt(ptsUs));
  fields[0] |= flags;
  fields.writeUInt32BE(data.length, 8);
  return Buffer.concat([fields, data]);
}

async function fixture(t, audio) {
  const sockets = [], commands = [];
  const ready = Promise.withResolvers();
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    sockets.push(socket);
    if (sockets.length === 1) socket.write(Buffer.of(0));
    if (sockets.length === (audio ? 2 : 1)) ready.resolve();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const tools = {
    async exec(_bin, args, options) {
      commands.push({ args, options });
      return { stdout: Buffer.from(args.includes('getprop') ? '33\r\n' : args.includes('tcp:0') ? String(port) : '') };
    },
    spawn(_bin, args, options) {
      commands.push({ args, options });
      return Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    },
  };
  const abort = new AbortController();
  const stream = androidRecording(target, AbortSignal.any([abort.signal, t.signal]), audio, env, tools);
  t.after(async () => {
    abort.abort();
    for (const socket of sockets) socket.destroy();
    server.close();
    await stream.return();
  });
  const first = stream.next();
  await Promise.race([ready.promise, first]);
  const launch = commands.find(({ args }) => args.includes('app_process'));
  return { stream, abort, commands, launch, port, sockets, first };
}

test('scrcpy v5.1 recording preserves H.264/AAC configuration, dimensions and device PTS across both sockets',
  { timeout: 4000 }, async t => {
    const { stream, abort, commands, launch, port, sockets: [video, sound], first } = await fixture(t, true);
    for (const option of ['audio=true', 'audio_source=output', 'audio_codec=aac', 'control=false', 'send_stream_meta=true']) {
      assert.ok(launch.args.includes(option), option);
    }
    assert.equal(launch.options.env.OMU_API_TOKEN, undefined);
    assert.equal(launch.options.env.ADB_SERVER_SOCKET, env.ADB_SERVER_SOCKET);
    const ptsUs = 0x123456789ab;
    const bytes = Buffer.concat([videoHeader, packet(config, 0x40), packet(key, 0x20, ptsUs)]);
    video.write(bytes.subarray(0, 2));
    video.write(bytes.subarray(2, 20));
    video.write(bytes.subarray(20));
    assert.deepEqual((await first).value, {
      track: 'video', data: config, ptsUs: 0, config: true, keyFrame: false, width: 720, height: 1280,
    });
    assert.deepEqual((await stream.next()).value, {
      track: 'video', data: key, ptsUs, config: false, keyFrame: true, width: 720, height: 1280,
    });
    const sample = Buffer.of(10, 20, 30);
    sound.write(Buffer.concat([Buffer.from('00616163', 'hex'), packet(aac, 0x40), packet(sample, 0, ptsUs + 2200)]));
    assert.deepEqual((await stream.next()).value, { track: 'audio', data: aac, ptsUs: 0, config: true, keyFrame: false });
    assert.deepEqual((await stream.next()).value, {
      track: 'audio', data: sample, ptsUs: ptsUs + 2200, config: false, keyFrame: false,
    });
    assert.deepEqual(commands.find(({ args }) => args.includes('--remove')).args.slice(2), ['forward', '--remove', 'tcp:' + port]);
    assert.equal(commands.filter(({ args }) => args.includes('rm')).length, 1);
    const pending = stream.next();
    abort.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(launch.options.signal.aborted, true);
  });

test('video-only recording skips audio preflight and stops even with a full output queue', { timeout: 4000 }, async t => {
  const { stream, launch, commands, sockets, first } = await fixture(t, false);
  assert.ok(launch.args.includes('audio=false'));
  assert.ok(!commands.some(({ args }) => args.includes('getprop')));
  sockets[0].write(Buffer.concat([videoHeader, packet(config, 0x40), ...Array(20).fill(packet(key, 0x20, 42))]));
  assert.equal((await first).value.config, true);
  await stream.return();
  assert.equal(sockets.length, 1);
  assert.equal(launch.options.signal.aborted, true);
});

test('Android 10 fails required audio before starting screen capture', async () => {
  const calls = [];
  const tools = { async exec(_bin, args) { calls.push(args); return { stdout: Buffer.from('29\n') }; } };
  await assert.rejects(androidRecording(target, new AbortController().signal, true, env, tools).next(), /RECORDING_AUDIO_UNAVAILABLE/);
  assert.deepEqual(calls, [['-s', target.id, 'shell', 'getprop', 'ro.build.version.sdk']]);
});

test('an unavailable audio stream and malformed frames fail without falling back to screenshots', { timeout: 4000 }, async t => {
  for (const code of [0, 1]) {
    const { sockets, first, launch } = await fixture(t, true);
    sockets[1].write(Buffer.of(0, 0, 0, code));
    await assert.rejects(first, /RECORDING_AUDIO_UNAVAILABLE/);
    assert.equal(launch.options.signal.aborted, true);
  }
  const { sockets, first, launch } = await fixture(t, false);
  sockets[0].write(Buffer.concat([videoHeader, Buffer.from('200000000000002affffffff', 'hex')]));
  await assert.rejects(first, /RECORDING_INVALID_PACKET/);
  assert.equal(launch.options.signal.aborted, true);
});

test('loss of one scrcpy socket interrupts a recording with the other socket idle', { timeout: 4000 }, async t => {
  const { sockets, first, launch } = await fixture(t, true);
  sockets[0].end(videoHeader.subarray(0, 9));
  await assert.rejects(first, /RECORDING_DISCONNECTED/);
  assert.equal(launch.options.signal.aborted, true);
});
