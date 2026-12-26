import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeIcons, useBundledIconLens, scanIcons } from '../../../dist/perception/iconlens.js';
import { compactObservation, observeArgs } from '../../../dist/cli/observe.js';
import { addIconHints } from '../../../dist/ai/conversation/perception.js';

test('explicit install skip leaves both an empty tree and an existing IconLens runtime untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omu-iconlens-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  await mkdir(scripts);
  const installer = join(scripts, 'install-iconlens.mjs');
  await copyFile(new URL('../../../scripts/install-iconlens.mjs', import.meta.url), installer);
  const env = { OMU_SKIP_ICONLENS_INSTALL: '1', PATH: scripts, HOME: root, USERPROFILE: root };
  const skip = () => execFileSync(process.execPath, [installer], {
    cwd: root, env, windowsHide: true, timeout: 5000, encoding: 'utf8',
  });
  assert.match(skip(), /Skipping IconLens installation/);
  assert.deepEqual(await readdir(root), ['scripts']);
  const runtime = join(root, 'runtime', 'iconlens');
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, 'version'), 'preinstalled');
  assert.match(skip(), /Skipping IconLens installation/);
  assert.equal(await readFile(join(runtime, 'version'), 'utf8'), 'preinstalled');
  useBundledIconLens(env, root);
  assert.equal(env.OMU_ICONLENS_MODEL_DIR, join(runtime, 'models'));
});

test('the app uses the bundled interpreter and local models without a host configuration', () => {
  const env = {};
  useBundledIconLens(env, 'My App');
  const root = join('My App', 'runtime', 'iconlens');
  assert.equal(env.OMU_ICONLENS_PYTHON, join(root, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3.11'));
  assert.equal(env.OMU_ICONLENS_MODEL_DIR, join(root, 'models'));
});

test('chat reuses the OCR frame and preserves existing matches ahead of icon guesses', async () => {
  const ocrImage = Buffer.from('checked frame');
  const matched = new Map([['h1', { label: 'back', x: 0.1, y: 0.1 }]]);
  await addIconHints({ ocrImage, matched }, AbortSignal.timeout(1000), async image => {
    assert.equal(image, ocrImage);
    return { icons: [
      { name: 'arrow', confidence: 0.99, x: 0.101, y: 0.1 },
      { name: 'search', confidence: 0.91, x: 0.9, y: 0.1 },
      { name: 'menu', confidence: 0.4, x: 0.5, y: 0.1 },
    ] };
  });
  assert.deepEqual([...matched.keys()], ['h1', 'i1']);
  assert.deepEqual(matched.get('i1'), { label: 'search', x: 0.9, y: 0.1, iconLens: true });
});

test('IconLens validates screenshot geometry and normalizes only valid detections', () => {
  const data = JSON.stringify([200, 400, [
    ['search', 0.94, [10, 20, 30, 60]],
    ['invalid', 1, [-1, 1, 10, 20]],
    ['invalid', 1, [10, 10, 20, 401]],
    ['invalid', 1.1, [0, 0, 10, 10]],
    ['', 1, [0, 0, 10, 10]],
  ]]);
  assert.throws(() => decodeIcons(data, { width: 400, height: 200 }), /INVALID_ICON_FRAME/);
  const icons = decodeIcons(data, { width: 200, height: 400 });
  assert.deepEqual(icons, [{ name: 'search', confidence: 0.94, bbox: [10, 20, 30, 60], x: 0.1, y: 0.1 }]);
  assert.equal(observeArgs(['--icons']).icons, true);
  assert.deepEqual(compactObservation({ controls: [], icons, iconStatus: 'ok' }).icons, icons);
});

test('missing Python degrades gracefully and cancellation still propagates', async t => {
  const python = process.env.OMU_ICONLENS_PYTHON;
  t.after(() => {
    if (python === undefined) delete process.env.OMU_ICONLENS_PYTHON;
    else process.env.OMU_ICONLENS_PYTHON = python;
  });
  process.env.OMU_ICONLENS_PYTHON = 'omu-missing-python-test';
  assert.equal((await scanIcons(Buffer.alloc(8), AbortSignal.timeout(3000))).iconStatus, 'unavailable');
  await assert.rejects(scanIcons(Buffer.alloc(8), AbortSignal.abort()), { name: 'AbortError' });
});
