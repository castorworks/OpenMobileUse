import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BufferSource, EncodedPacketSink, Input, MP4 } from 'mediabunny';
import { writeSegments } from '../../../dist/service/recording/segments.js';
import { recordingPackets } from '../../helpers/recording-packets.mjs';

const [avc, aac, idr, sound] = recordingPackets();
const key = us => ({ ...idr, ptsUs: idr.ptsUs + us });
const delta = us => ({ ...key(us), keyFrame: false, data: Buffer.from('00000001419a3813ea', 'hex') });
const audio = index => ({ ...sound, ptsUs: sound.ptsUs + Math.round(index * 1024 * 1e6 / 48000) });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'omu-segments-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = [], published = [];
  let ready = 0;
  const output = () => {
    const path = join(dir, files.length + '.mp4');
    files.push(path);
    return path;
  };
  const publish = async durationMs => {
    const source = new BufferSource(await readFile(files.at(-1)));
    const movie = new Input({ source, formats: [MP4] });
    try {
      const video = await movie.getPrimaryVideoTrack();
      const sink = new EncodedPacketSink(video);
      assert.equal((await sink.getFirstPacket({ verifyKeyPackets: true })).type, 'key');
      const times = (await Array.fromAsync(sink.packets())).map(p => Math.round(1000 * p.timestamp));
      const track = await movie.getPrimaryAudioTrack();
      const samples = track && await Array.fromAsync(new EncodedPacketSink(track).packets());
      published.push({ times, durationMs, samples });
    } finally {
      movie.dispose();
    }
  };
  return {
    files, published, get starts() { return ready; },
    write(source, withAudio = false, interval = 1, seal = publish) {
      return writeSegments(source, withAudio, interval, output, () => ready++, seal);
    },
  };
}

test('one continuous capture splits at the following IDR and repeats inline codec headers', async t => {
  const f = await fixture(t);
  let subscriptions = 0;
  async function* frames() {
    subscriptions++;
    yield { ...idr, data: Buffer.concat([avc.data, idr.data]) };
    yield delta(500000);
    yield delta(1050000);
    assert.equal(f.published.length, 0);
    yield key(1600000);
    assert.equal(f.published.length, 1);
    yield delta(2700000);
    yield key(3000000);
    yield delta(3100000);
  }
  await f.write(frames());
  assert.equal(subscriptions, 1);
  assert.equal(f.starts, 1);
  assert.equal(f.files.length, 3);
  assert.deepEqual(f.published.map(p => p.times), [[0, 500, 1050], [0, 1100], [0, 100]]);
  assert.deepEqual(f.published.slice(0, 2).map(p => p.durationMs), [1600, 1400]);
});

test('AAC that leads or trails video stays on the device timeline, once per sample', async t => {
  const f = await fixture(t);
  async function* frames() {
    yield* [avc, aac, idr];
    for (let i = 0; i < 55; i++) yield audio(i);
    yield delta(1010000);
    yield key(1024000);
    yield delta(1057000);
    yield key(2048000);
    yield delta(2081000);
    for (let i = 55; i < 109; i++) yield audio(i);
  }
  await f.write(frames(), true);
  assert.equal(f.starts, 1);
  assert.deepEqual(f.published.map(p => p.times), [[0, 1010], [0, 33], [0, 33]]);
  assert.deepEqual(f.published.map(p => p.samples.length), [48, 48, 13]);
  for (const part of f.published) {
    assert.ok(part.samples.every((p, i) => Math.abs(p.timestamp - i * 1024 / 48000) < 0.0001));
  }
});

test('a stop during an incomplete cut appends the tail to the last playable file', async t => {
  const f = await fixture(t);
  async function* frames() {
    yield* recordingPackets();
    yield key(1500000);
    yield delta(1550000);
    yield audio(1);
  }
  await f.write(frames(), true);
  assert.equal(f.files.length, 1);
  assert.deepEqual(f.published[0].times, [0, 1500, 1550]);
  assert.equal(f.published[0].samples.length, 2);
});

test('only a disconnected, already playable prefix may be published on failure', async t => {
  for (const [issue, ready, expected] of [
    ['RECORDING_DISCONNECTED', true, 1],
    ['RECORDING_DISCONNECTED', false, 0],
    ['UNAUTHORIZED', true, 0],
    ['RECORDING_FORMAT_CHANGED', true, 0],
  ]) {
    const f = await fixture(t);
    async function* frames() {
      if (ready) yield* recordingPackets();
      else yield avc;
      throw Error(issue);
    }
    await assert.rejects(f.write(frames(), true), { message: issue });
    assert.equal(f.published.length, expected);
  }
});

test('publication failures release the underlying capture, and skew cannot grow without bound', async t => {
  const f = await fixture(t);
  let released = false;
  async function* frames() {
    try {
      yield* [avc, idr, key(1000000)];
      assert.fail('capture was consumed after the publication failure');
    } finally { released = true; }
  }
  await assert.rejects(f.write(frames(), false, 1, async () => { throw Error('DISK_FULL'); }), /DISK_FULL/);
  assert.ok(released);
  async function* stalled() {
    yield* recordingPackets();
    for (let i = 0; i < 8300; i++) yield audio(50 + i);
  }
  await assert.rejects(f.write(stalled(), true), /RECORDING_STREAM_STALLED/);
  assert.equal(f.published.length, 0);
});
