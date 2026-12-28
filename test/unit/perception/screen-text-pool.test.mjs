import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { ScreenTextPool } from '../../../dist/perception/ocr/pool.js';

class FakeWorker extends EventEmitter {
  frames = [];
  stopped = false;
  ref() { this.busy = true; }
  unref() { this.busy = false; }
  postMessage(frame) { this.frames.push(frame.image.toString()); }
  async terminate() { this.stopped = true; }
}

function setup(idleMs, timeoutMs) {
  const workers = [];
  const pool = new ScreenTextPool(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  }, idleMs, timeoutMs);
  const run = (text, signal = new AbortController().signal) =>
    pool.recognize(Buffer.from(text), { width: 100, height: 200 }, signal);
  return { run, workers, pool };
}

test('stopping the pool rejects queued work without launching another process', async () => {
  const { run, workers, pool } = setup();
  const jobs = ['a', 'b', 'c'].map(name => assert.rejects(run(name), /SCREEN_TEXT_UNAVAILABLE/));
  pool.stop();
  await Promise.all(jobs);
  assert.equal(workers.length, 2);
  assert.ok(workers.every(worker => worker.stopped));
});

test('portable OCR is lazy, uses at most two engines, and hands off queued reads in order', async () => {
  const { workers, run } = setup();
  assert.equal(workers.length, 0);
  const jobs = ['a', 'b', 'c', 'd'].map(name => run(name));
  assert.equal(workers.length, 2);
  const [a, b] = workers;
  b.emit('message', ['b']);
  a.emit('message', ['a']);
  assert.deepEqual(b.frames, ['b', 'c']);
  assert.deepEqual(a.frames, ['a', 'd']);
  assert.equal(a.busy, true);
  a.emit('message', ['d']);
  b.emit('message', ['c']);
  assert.deepEqual(await Promise.all(jobs), [['a'], ['b'], ['c'], ['d']]);
  assert.equal(a.busy || b.busy, false);
});

test('cancelling a waiting or active screenshot only affects its own read', async () => {
  const { workers, run } = setup();
  const active = new AbortController(), waiting = new AbortController();
  const a = run('a', active.signal), b = run('b'), c = run('c', waiting.signal), d = run('d');
  waiting.abort(Error('SKIP_FRAME'));
  active.abort(Error('CANCELLED'));
  workers[0].emit('message', ['late']);
  await Promise.all([assert.rejects(a, /CANCELLED/), assert.rejects(c, /SKIP_FRAME/)]);
  assert.equal(workers[0].stopped, true);
  assert.equal(workers[1].stopped, false);
  assert.deepEqual(workers[2].frames, ['d']);
  workers[2].emit('message', ['d']);
  workers[1].emit('message', ['b']);
  assert.deepEqual(await Promise.all([b, d]), [['b'], ['d']]);
});

test('worker errors, invalid frames and early exits retire the engine before reuse', async () => {
  const { workers, run } = setup();
  for (const event of ['error', 'message', 'exit']) {
    const job = run('frame');
    const worker = workers.at(-1);
    worker.emit(event, event === 'error' ? Error('worker failed') : null);
    await assert.rejects(job, /SCREEN_TEXT_UNAVAILABLE/);
    assert.equal(worker.stopped, true);
  }
  const ok = run('valid');
  workers.at(-1).emit('message', []);
  assert.deepEqual(await ok, []);
  assert.equal(workers.length, 4);
});

test('timeouts cover the queue as well as recognition, and warm workers expire while idle', async () => {
  const { workers, run } = setup(10, 20);
  const jobs = ['a', 'b', 'c'].map(name => assert.rejects(run(name), /SCREEN_TEXT_UNAVAILABLE/));
  await Promise.all([...jobs, sleep(60)]);
  assert.ok(workers.every(worker => worker.stopped));
  const ok = run('image');
  workers.at(-1).emit('message', []);
  await ok;
  await sleep(40);
  assert.equal(workers.at(-1).stopped, true);
});

test('real portable OCR returns independent results and idle engines do not keep a CLI alive', () => {
  const url = new URL('../../../dist/perception/ocr/text.js', import.meta.url);
  const program = `
    import { recognizePortableText } from ${JSON.stringify(url.href)};
    import { readFileSync } from 'node:fs';
    const image = readFileSync(0);
    const signal = new AbortController().signal;
    const read = width => recognizePortableText(image, { width, height: 300 }, signal);
    const first = await read(600);
    first[0].text = 'changed in caller';
    const [cached] = await read(600);
    const [resized] = await read(1200);
    process.stdout.write(JSON.stringify([cached.text, cached.x, resized.x]));
  `;
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300">
    <rect width="100%" height="100%" fill="white"/>
    <text x="80" y="155" font-family="Arial, sans-serif" font-size="60">OPEN SETTINGS</text>
  </svg>`)).png().toBuffer().then(input => {
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', program], {
      input, timeout: 20_000, encoding: 'utf8',
    });
    const [text, x, scaled] = JSON.parse(output);
    assert.equal(text, 'OPEN SETTINGS');
    assert.equal(scaled, x / 2);
  });
});
