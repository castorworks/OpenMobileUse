import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { BufferSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import sharp from 'sharp';
import { Harmony } from '../../../dist/devices/harmony/driver.js';
import { harmonyRecordingFrames, platformRecording } from '../../../dist/service/devices/platform-recording.js';
import { writeRecording } from '../../../dist/service/recording/mp4.js';
import { recordingPackets } from '../../helpers/recording-packets.mjs';

const harmony = { platform: 'harmony', id: 'test-harmony' };
const ios = { platform: 'ios', id: 'test-ios' };
const ffmpeg = process.env.OMU_FFMPEG_PATH;
const [config, idr] = recordingPackets(false);
const key = { format: 'h264', keyFrame: true, data: Buffer.concat([config.data, idr.data]) };
const delta = { format: 'h264', keyFrame: false, data: Buffer.from('00000001419a3813ea', 'hex') };
async function* stream(...frames) { yield* frames; }

function override(t, value) {
  const old = process.env.OMU_FFMPEG_PATH;
  process.env.OMU_FFMPEG_PATH = value;
  t.after(() => {
    if (old === undefined) delete process.env.OMU_FFMPEG_PATH;
    else process.env.OMU_FFMPEG_PATH = old;
  });
}

test('HOScrcpy passes through the exact Annex B stream and preserves arrival timing without FFmpeg', async t => {
  override(t, 'not-an-absolute-executable');
  const source = async function* () {
    yield delta; // incomplete GOP
    yield key;
    await sleep(35);
    yield delta;
  };
  const result = await Array.fromAsync(platformRecording(harmony, t.signal, source));
  assert.equal(result.length, 2);
  assert.equal(result[0].data, key.data);
  assert.equal(result[0].keyFrame, true);
  assert.equal(result[0].width, 16);
  assert.equal(result[0].height, 16);
  assert.equal(result[1].data, delta.data);
  assert.ok(result[1].ptsUs - result[0].ptsUs > 25000);
  const broken = stream({ ...key, data: Buffer.from('0000016700000000000100', 'hex') });
  await assert.rejects(platformRecording(harmony, t.signal, broken).next(), /RECORDING_VIDEO_INVALID/);
});

test('HOScrcpy falls back only before video starts and never replaces another encoder', { timeout: 5000 }, async t => {
  const data = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toBuffer();
  const capture = t.mock.method(Harmony.prototype, 'screenshot', async () => data);
  const close = t.mock.method(Harmony.prototype, 'close');
  const started = harmonyRecordingFrames(harmony, t.signal, () => stream(key));
  assert.deepEqual((await started.next()).value, key);
  await assert.rejects(started.next(), /RECORDING_DISCONNECTED/);
  assert.equal(capture.mock.callCount(), 0);
  const busy = harmonyRecordingFrames(harmony, t.signal, () => stream());
  assert.deepEqual((await busy.next()).value, { format: 'png', data });
  await busy.return();
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('unavailable WDA, missing FFmpeg and unexpected platform are explicit', async t => {
  override(t, 'relative-ffmpeg');
  const image = { format: 'jpeg', data: Buffer.of(0xff, 0xd8) };
  await assert.rejects(platformRecording(ios, t.signal, stream(image)).next(), /RECORDING_FFMPEG_UNAVAILABLE/);
  await assert.rejects(platformRecording(ios, t.signal, async function* () {
    throw Error('WDA_UNAVAILABLE');
  }).next(), /RECORDING_WDA_UNAVAILABLE/);
  await assert.rejects(platformRecording({ platform: 'android' }, t.signal, stream()).next(), /RECORDING_UNSUPPORTED/);
});

test('encoder failure cancels an outstanding WDA read and releases the image source', { timeout: 5000 }, async t => {
  // Node rejects FFmpeg arguments and exits immediately, simulating a failed codec startup.
  override(t, process.execPath);
  const data = await sharp({ create: { width: 32, height: 16, channels: 3, background: 'red' } }).jpeg().toBuffer();
  let released = false;
  await assert.rejects(platformRecording(ios, t.signal, async function* (signal) {
    try {
      yield { format: 'jpeg', data };
      await sleep(15000, undefined, { signal });
    } finally { released = true; }
  }).next(), /RECORDING_ENCODER_FAILED/);
  assert.equal(released, true);
});

// Opt in to a local encoder for an independent full-file decode. Most hosts
// can run the other tests without an FFmpeg installation.
if (ffmpeg) {
  for (const [target, format] of [[ios, 'jpeg'], [harmony, 'png']]) {
    test(target.platform + ' ' + format + ' images encode to a playable, timestamped MP4 with no audio',
      { timeout: 12000 }, async t => {
        const directory = await mkdtemp(join(tmpdir(), 'omu-mp4-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const file = join(directory, 'recording.mp4');
        const image = async background => ({
          format, data: await sharp({ create: { width: 111, height: 233, channels: 3, background } }).toFormat(format).toBuffer(),
        });
        const red = await image('red'), blue = await image('blue');
        async function* frames() {
          for (let index = 0; index < 32; index++) {
            if (index === 3) await sleep(150);
            yield index % 2 ? blue : red;
          }
        }
        const encoded = await Array.fromAsync(platformRecording(target, t.signal, frames));
        assert.equal(encoded.length, 32);
        assert.equal(encoded[0].width, 112);
        assert.equal(encoded[0].height, 234);
        assert.ok(encoded[3].ptsUs - encoded[2].ptsUs >= 130000);
        assert.ok(encoded.filter(p => p.keyFrame).length >= 2);
        // Also validate the cropped high-profile SPS parser with a real stream.
        const hos = await platformRecording(harmony, t.signal,
          stream({ ...encoded[0], format: 'h264' })).next();
        assert.equal(hos.value.width, 112);
        assert.equal(hos.value.height, 234);
        let ready = false;
        await writeRecording(file, encoded, false, () => { ready = true; });
        assert.ok(ready);
        const input = new Input({ source: new BufferSource(await readFile(file)), formats: [MP4] });
        t.after(() => input.dispose());
        assert.equal(await input.getPrimaryAudioTrack(), null);
        const video = await input.getPrimaryVideoTrack();
        const decoded = await Array.fromAsync(new EncodedPacketSink(video).packets());
        assert.equal(decoded.length, 32);
        await promisify(execFile)(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'],
          { timeout: 5000, windowsHide: true });
      });
  }

  test('large PNG captures span pipe reads, downscale and decode without truncation', { timeout: 10000 }, async t => {
    const raw = { width: 900, height: 1600, channels: 3 };
    const data = await sharp(randomBytes(raw.width * raw.height * 3), { raw }).png().toBuffer();
    const picture = { format: 'png', data };
    const encoded = await Array.fromAsync(platformRecording(harmony, t.signal, stream(picture, picture, picture)));
    assert.equal(encoded.length, 3);
    assert.ok(encoded[0].data.length > 65536);
    assert.deepEqual([encoded[0].width, encoded[0].height], [720, 1280]);
    const directory = await mkdtemp(join(tmpdir(), 'omu-hos-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'large.mp4');
    await writeRecording(file, encoded, false, () => {});
    await promisify(execFile)(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'],
      { timeout: 5000, windowsHide: true });
  });

  test('stopping a still iPhone recording also closes a pending MJPEG stream', { timeout: 5000 }, async t => {
    const data = await sharp({ create: { width: 96, height: 192, channels: 3, background: 'red' } }).jpeg().toBuffer();
    const ctrl = new AbortController();
    let closed = false;
    const video = platformRecording(ios, AbortSignal.any([t.signal, ctrl.signal]), async function* (signal) {
      try {
        yield { format: 'jpeg', data };
        await sleep(15000, undefined, { signal });
      } finally { closed = true; }
    });
    assert.ok((await video.next()).value.keyFrame);
    const pending = video.next();
    ctrl.abort(Error('CANCELLED'));
    await assert.rejects(pending, /CANCELLED/);
    assert.ok(closed);
  });
}
