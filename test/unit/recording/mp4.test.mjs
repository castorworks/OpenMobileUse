import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BufferSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import { writeRecording } from '../../../dist/service/recording/mp4.js';
import { recordingPackets } from '../../helpers/recording-packets.mjs';

async function destination(t) {
  const dir = await mkdtemp(join(tmpdir(), 'omu-recording-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return join(dir, 'recording.mp4');
}

async function read(t, path) {
  const input = new Input({ source: new BufferSource(await readFile(path)), formats: [MP4] });
  t.after(() => input.dispose());
  return input;
}

test('fragmented MP4 streams out before stop, preserving the shared device clock and variable frame times', async t => {
  const file = await destination(t);
  const [avc, aac, idr, sound] = recordingPackets();
  const times = [10000, 55000, 1210000, 1275000, 2410000, 2460000];
  const delta = { ...idr, keyFrame: false, data: Buffer.from('00000001419a3813ea', 'hex') };
  let ready = 0;
  async function* packets() {
    yield avc;
    yield aac;
    for (let i = 0; i < times.length; i += 2) {
      const base = idr.ptsUs + times[i];
      yield { ...idr, ptsUs: base };
      yield { ...delta, ptsUs: idr.ptsUs + times[i + 1] };
      if (!i) assert.equal(ready, 0);
      // The first audio frame arrives later but was captured earlier.
      for (let j = i * 28; j < (i + 2) * 28; j++)
        yield { ...sound, ptsUs: sound.ptsUs + Math.round(j * 1024 * 1e6 / 48000) };
    }
    assert.equal(ready, 1);
    assert.ok((await stat(file)).size > 1000);
  }
  const { durationMs } = await writeRecording(file, packets(), true, () => ready++);
  assert.equal(durationMs, 3584);
  const input = await read(t, file);
  const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
  assert.equal(await video.getCodec(), 'avc');
  assert.equal(await video.getCodedWidth(), 16);
  assert.equal(await video.getCodedHeight(), 16);
  assert.equal(await audio.getCodec(), 'aac');
  assert.equal(await audio.getSampleRate(), 48000);
  assert.equal(await audio.getNumberOfChannels(), 2);
  assert.equal(await audio.getFirstTimestamp(), 0);
  const frames = await Array.fromAsync(new EncodedPacketSink(video).packets());
  assert.deepEqual(frames.map(f => Math.round(f.timestamp * 1000)), times.map(x => x / 1000));
  assert.deepEqual(frames.map(f => f.type), ['key', 'delta', 'key', 'delta', 'key', 'delta']);
  assert.equal(Math.round(await input.computeDuration() * 1000), durationMs);
});

test('a single static picture can last until stop and audio is excluded on request', async t => {
  const file = await destination(t);
  async function* packets() {
    yield* recordingPackets();
    await sleep(75);
  }
  const { durationMs } = await writeRecording(file, packets(), false, () => {});
  assert.ok(durationMs >= 60);
  const input = await read(t, file);
  assert.equal(await input.getPrimaryAudioTrack(), null);
  assert.ok(Math.abs(await input.computeDuration() * 1000 - durationMs) < 1);
});

test('separate and inline parameter sets both produce independent AVC key frames', async t => {
  const [config, idr] = recordingPackets(false);
  const at = config.data.indexOf(Buffer.from([0, 0, 0, 1]), 4);
  const split = [{ ...config, data: config.data.subarray(0, at) }, { ...config, data: config.data.subarray(at) }];
  for (const packets of [
    [...split, idr, ...split],
    [{ ...idr, data: Buffer.concat([config.data, idr.data]) }],
  ]) {
    const file = await destination(t);
    await writeRecording(file, packets, false, () => {});
    const track = await (await read(t, file)).getPrimaryVideoTrack();
    const first = await new EncodedPacketSink(track).getFirstPacket({ verifyKeyPackets: true });
    assert.equal(first.type, 'key');
  }
});

test('invalid media cannot count as starting a recording', async t => {
  const file = await destination(t);
  const [video, audio, idr, frame] = recordingPackets();
  let ready = 0;
  for (const [packets, error] of [
    [[video, audio, idr], /RECORDING_AUDIO_UNAVAILABLE/],
    [[video, audio, frame], /RECORDING_VIDEO_INVALID/],
    [[video, audio, { ...idr, data: Buffer.from([0, 0, 1, 1, 2]) }, frame], /RECORDING_VIDEO_INVALID/],
    [[{ ...video, data: Buffer.alloc(2) }, idr], /RECORDING_VIDEO_INVALID/],
    [[video, { ...audio, data: Buffer.alloc(2) }, idr, frame], /RECORDING_AUDIO_INVALID/],
    [[video, audio, idr, { ...video, width: 32 }], /RECORDING_FORMAT_CHANGED/],
    [[audio, ...Array(8200).fill(frame)], /RECORDING_STREAM_STALLED/],
  ]) {
    await assert.rejects(writeRecording(file, packets, true, () => ready++), error);
    await rm(file);
  }
  assert.equal(ready, 0);
});

test('recording refuses to overwrite existing files and propagates interruption', async t => {
  const file = await destination(t);
  await writeFile(file, 'original');
  await assert.rejects(writeRecording(file, recordingPackets(), true, () => {}), { code: 'EEXIST' });
  assert.equal(await readFile(file, 'utf8'), 'original');
  async function* interrupted() {
    yield* recordingPackets();
    throw Error('RECORDING_INTERRUPTED');
  }
  await assert.rejects(writeRecording(file + '.part', interrupted(), true, () => {}), /RECORDING_INTERRUPTED/);
  await rm(file + '.part');
});
