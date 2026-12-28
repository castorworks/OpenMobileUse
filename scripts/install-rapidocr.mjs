import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the optional OCR dependencies separate from IconLens. Upgrading either
// runtime must not mutate the other's packages or install into the host Python.
const runtime = fileURLToPath(new URL('../runtime/', import.meta.url));
const target = join(runtime, 'rapidocr');
const python = join(runtime, 'iconlens', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3.11');
const version = '3.10.1-1-' + process.platform + '-' + process.arch;
const detector = 'PP-OCRv6_det_tiny.onnx';
const recognizer = 'PP-OCRv6_rec_small.onnx';
const source = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv6/det/';
// Pinned by RapidOCR 3.10.1's default_models.yaml. The wheel already contains Small Rec.
const hashes = {
  [detector]: 'f42c0fbd294d95eac1a550e131b277dac97462c8025fa4b6c3cec1b7894bd3d5',
  [recognizer]: '6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884',
};

async function verifyModels(dir) {
  for (const [name, expected] of Object.entries(hashes)) {
    const model = await readFile(join(dir, 'models', name));
    if (createHash('sha256').update(model).digest('hex') !== expected) throw Error('Checksum mismatch for ' + name);
  }
}

function checkPackages(packages) {
  execFileSync(python, ['-I', '-B', '-c',
    'import sys; sys.path.insert(0, sys.argv[1]); from rapidocr import RapidOCR; import onnxruntime', packages],
    { windowsHide: true, timeout: 30_000 });
}

async function installed() {
  try {
    if (await readFile(join(target, 'version'), 'utf8') !== version) return false;
    await verifyModels(target);
    checkPackages(join(target, 'packages'));
    return true;
  } catch {
    return false;
  }
}

async function install() {
  if (!(await stat(python).catch(() => undefined))?.isFile()) throw Error('Bundled Python is unavailable');
  if (await installed()) return;
  const stage = await mkdtemp(join(runtime, '.rapidocr-'));
  const packages = join(stage, 'packages');
  const models = join(stage, 'models');
  const run = (bin, args) => execFileSync(bin, args, { stdio: 'inherit', windowsHide: true, timeout: 300_000 });
  try {
    // Reuse the bundled numpy, Pillow, OpenCV and ONNX Runtime. Only the pure
    // Python ANTLR runtime required by OmegaConf ships without a wheel.
    run(python, ['-I', '-B', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input',
      '--target', packages, '--no-compile', '--no-warn-script-location', '--no-deps', '--timeout', '30', '--retries', '2',
      '--only-binary=:all:', '--no-binary=antlr4-python3-runtime', 'rapidocr==3.10.1', 'pyclipper==1.4.0',
      'shapely==2.1.2', 'PyYAML==6.0.3', 'six==1.17.0', 'tqdm==4.67.1', 'omegaconf==2.3.0',
      'antlr4-python3-runtime==4.9.3', 'colorlog==6.10.1', 'colorama==0.4.6', 'requests==2.34.2',
      'certifi==2026.11.20', 'charset_normalizer==3.5.3', 'idna==3.22', 'urllib3==2.8.0']);
    await mkdir(models);
    const defaults = join(packages, 'rapidocr', 'models');
    await rename(join(defaults, recognizer), join(models, recognizer));
    await rm(defaults, { recursive: true });
    run('curl', ['-fsSL', '--connect-timeout', '10', '--max-time', '60', '--retry', '1',
      '--retry-max-time', '90', '-o', join(models, detector), source + detector]);
    await verifyModels(stage);
    checkPackages(packages);
    await writeFile(join(stage, 'version'), version);

    const previous = join(runtime, '.rapidocr-previous-' + randomUUID());
    const replacing = await rename(target, previous).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    try { await rename(stage, target); }
    catch (error) {
      if (replacing) await rename(previous, target);
      throw error;
    }
    if (replacing) await rm(previous, { recursive: true, force: true });
    console.log('Installed RapidOCR ' + version);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.env.OMU_SKIP_RAPIDOCR_INSTALL === '1' || process.env.OMU_SKIP_ICONLENS_INSTALL === '1') {
  console.log('Skipping RapidOCR installation');
} else {
  try { await install(); }
  catch (error) {
    if (process.env.OMU_REQUIRE_RAPIDOCR === '1') throw error;
    console.warn('RapidOCR installation failed. Offline Tesseract remains available.', error.message);
  }
}
