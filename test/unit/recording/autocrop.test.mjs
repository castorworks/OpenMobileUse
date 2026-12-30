import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { FilePathSource, Input, MP4 } from 'mediabunny';
import { autoCropRecording, repeatedIntro } from '../../../dist/service/recording/autocrop.js';

test('a moving intro must repeat in sequence, not just show a static title', () => {
  const intro = Buffer.concat(Array.from({ length: 32 }, (_, i) => Buffer.alloc(1024, i * 7)));
  const still = Buffer.alloc(intro.length, 30);
  assert.equal(repeatedIntro(still, still, 12000, 0), undefined);
  assert.equal(repeatedIntro(intro, Buffer.from(intro).reverse(), 12000, 0), undefined);
  assert.deepEqual(repeatedIntro(intro, intro, 12000, 0), { startMs: 0, endMs: 12000 });
});

const ffmpeg = process.env.OMU_FFMPEG_PATH;
const exec = promisify(execFile);

test('an aborted crop never starts an encoder or creates a destination', async () => {
  const controller = new AbortController();
  controller.abort(Error('CANCELLED'));
  await assert.rejects(autoCropRecording('source', 'target', controller.signal, {
    durationMs: 5000, audio: false,
  }), /CANCELLED/);
});

async function fixture(t, input) {
  const root = await mkdtemp(join(tmpdir(), 'omu-crop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'in.mp4.tmp');
  const file = join(root, 'out.mp4.tmp');
  await exec(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...input,
    '-c:v', 'libx264', '-g', '20', '-bf', '0', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', source], { windowsHide: true, timeout: 20000 });
  return { root, source, file };
}

if (ffmpeg) {
  test('two recorded progress resets select a single cycle even when the sample windows overlap', { timeout: 30000 }, async t => {
    const { source, file } = await fixture(t, [
      '-f', 'lavfi', '-i', 'smptebars=size=596x336:rate=20:duration=1',
      '-f', 'lavfi', '-i', 'testsrc2=size=596x336:rate=20:duration=4',
      '-f', 'lavfi', '-i', 'testsrc2=size=596x336:rate=20:duration=1',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,pad=596:1280:0:408:color=0x151515,' +
        'drawbox=x=27:y=1158:w=542:h=3:color=0x2d2d2d:t=fill,' +
        "drawbox=x=27:y=1158:w=540:h=3:color=0x6c6c6c:t=fill:enable='lt(t,1)+between(t,4,4.99)'",
    ]);
    const result = await autoCropRecording(source, file, t.signal, {
      seekMs: 2700, finder: true, durationMs: 6000, loop: true, audio: false,
    });
    assert.deepEqual([result.width, result.height], [596, 336]);
    assert.ok(Math.abs(result.startMs - 1000) < 55 && Math.abs(result.endMs - 5000) < 55, JSON.stringify(result));
  });

  test('landscape player on a tall screen trims a verified loop and removes stationary UI', { timeout: 30000 }, async t => {
    const { source, file } = await fixture(t, [
      '-f', 'lavfi', '-i', 'smptebars=size=596x336:rate=20:duration=1',
      '-f', 'lavfi', '-i', 'testsrc2=size=596x336:rate=20:duration=4',
      '-f', 'lavfi', '-i', 'testsrc2=size=596x336:rate=20:duration=1',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,pad=596:1280:0:228:color=0x151515,' +
        'drawbox=x=27:y=980:w=542:h=3:color=0x2d2d2d:t=fill,' +
        "drawbox=x=27:y=980:w=540:h=3:color=0x6c6c6c:t=fill:enable='between(t,4,4.99)'," +
        'drawbox=x=28:y=900:w=350:h=33:color=white:t=fill',
    ]);
    const result = await autoCropRecording(source, file, t.signal, { seekMs: 1150, finder: true, durationMs: 6000, audio: false });
    assert.deepEqual([result.width, result.height], [596, 336]);
    assert.ok(Math.abs(result.startMs - 1000) < 55, JSON.stringify(result));
    assert.ok(Math.abs(result.endMs - 5000) < 55, JSON.stringify(result));
    const clip = new Input({ source: new FilePathSource(file), formats: [MP4] });
    try {
      assert.equal((await clip.getAudioTracks()).length, 0);
      assert.ok(Math.abs(await clip.computeDuration() - 4) < .1);
    } finally { clip.dispose(); }
  });

  test('portrait content and requested AAC are preserved, output cannot overwrite another file', { timeout: 30000 }, async t => {
    const { root, source, file } = await fixture(t, [
      '-f', 'lavfi', '-i', 'testsrc2=size=180x360:rate=16:duration=3',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:duration=3', '-c:a', 'aac',
    ]);
    const options = { durationMs: 3000, audio: true };
    const result = await autoCropRecording(source, file, t.signal, options);
    assert.deepEqual([result.width, result.height], [180, 360]);
    const clip = new Input({ source: new FilePathSource(file), formats: [MP4] });
    try { assert.equal((await clip.getAudioTracks()).length, 1); } finally { clip.dispose(); }
    const existing = join(root, 'keep.mp4');
    await writeFile(existing, 'original');
    await assert.rejects(autoCropRecording(source, existing, t.signal, options), { code: 'EEXIST' });
    assert.equal(await readFile(existing, 'utf8'), 'original');
  });

  test('a static black player fails without publishing an empty crop', { timeout: 15000 }, async t => {
    const { source, file } = await fixture(t, ['-f', 'lavfi', '-i', 'color=black:size=320x640:rate=15:duration=3']);
    await assert.rejects(autoCropRecording(source, file, t.signal, { durationMs: 3000, audio: false }),
      /RECORDING_CROP_UNVERIFIED/);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });
}
