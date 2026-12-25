import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { decodeIcons, useBundledIconLens, scanIcons } from '../../../dist/perception/iconlens.js';
import { compactObservation, observeArgs } from '../../../dist/cli/observe.js';
import { addIconHints } from '../../../dist/ai/conversation/perception.js';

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
