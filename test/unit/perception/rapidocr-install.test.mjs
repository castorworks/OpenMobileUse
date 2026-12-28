import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyServiceRuntime } from '../../../desktop/build/copy-runtime.mjs';

async function staging(t) {
  const root = await mkdtemp(join(tmpdir(), 'omu rapidocr-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, 'scripts');
  await mkdir(scripts);
  const installer = join(scripts, 'install-rapidocr.mjs');
  await copyFile(new URL('../../../scripts/install-rapidocr.mjs', import.meta.url), installer);
  const install = env => spawnSync(process.execPath, [installer], {
    cwd: root, env: { PATH: scripts, HOME: root, USERPROFILE: root, ...env }, windowsHide: true,
    timeout: 5000, encoding: 'utf8',
  });
  return { root, runtime: join(root, 'runtime', 'rapidocr'), install };
}

test('both download opt-outs leave an existing RapidOCR runtime untouched', async t => {
  const { root, runtime, install } = await staging(t);
  const skip = { OMU_SKIP_ICONLENS_INSTALL: '1' };
  assert.match(install(skip).stdout, /Skipping RapidOCR installation/);
  assert.deepEqual(await readdir(root), ['scripts']);
  await mkdir(runtime, { recursive: true });
  await writeFile(join(runtime, 'version'), 'existing');
  assert.match(install({ OMU_SKIP_RAPIDOCR_INSTALL: '1' }).stdout, /Skipping RapidOCR installation/);
  assert.equal(await readFile(join(runtime, 'version'), 'utf8'), 'existing');
});

test('missing bundled Python allows offline OCR by default and fails a required installation', async t => {
  const { root, install } = await staging(t);
  const optional = install({});
  assert.equal(optional.status, 0);
  assert.match(optional.stderr, /Offline Tesseract remains available/);
  const required = install({ OMU_REQUIRE_RAPIDOCR: '1' });
  assert.equal(required.status, 1);
  assert.match(required.stderr, /Bundled Python is unavailable/);
  assert.deepEqual(await readdir(root), ['scripts']);
});

test('desktop staging copies the installed RapidOCR package and weights only when ready', async t => {
  const { root, runtime } = await staging(t);
  const out = join(root, 'out');
  await mkdir(join(root, 'dist'));
  for (const folder of ['packages', 'models']) {
    await mkdir(join(runtime, folder), { recursive: true });
    await writeFile(join(runtime, folder, 'asset'), folder);
  }
  await copyServiceRuntime(root, out);
  assert.deepEqual(await readdir(out), ['dist']);
  await writeFile(join(runtime, 'version'), 'verified');
  await copyServiceRuntime(root, out);
  const copied = join(out, 'runtime', 'rapidocr');
  assert.equal(await readFile(join(copied, 'version'), 'utf8'), 'verified');
  for (const folder of ['packages', 'models'])
    assert.equal(await readFile(join(copied, folder, 'asset'), 'utf8'), folder);
});
