import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = process.argv[2] ? resolve(process.argv[2]) : project;
const { recognizePortableText } = await import(pathToFileURL(join(root, 'dist', 'perception', 'ocr', 'text.js')));
const options = { windowsHide: true, timeout: 30_000, encoding: 'utf8' };
const cli = (...args) => execFileSync(process.execPath, [join(root, 'dist', 'cli.js'), ...args], options);
assert.match(cli('--lang', 'zh-CN', '--help'), /环境变量/);
assert.match(cli('--lang', 'en', 'chat', '--help'), /omu chat --device/);
console.log('CLI help OK');

const width = 600, height = 300;
const image = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="100%" height="100%" fill="white"/>
  <text x="80" y="155" font-family="Arial, sans-serif" font-size="60">OPEN SETTINGS</text>
</svg>`)).png().toBuffer();
function checkText(lines) {
  assert.match(lines.map(line => line.text).join(' '), /OPEN\s*SETTINGS/i);
}
checkText(await recognizePortableText(image, { width, height }, AbortSignal.timeout(25_000)));
console.log('Portable OCR OK');
const rapid = await import(pathToFileURL(join(root, 'dist', 'perception', 'ocr', 'rapidocr.js')));
if (rapid.rapidOcrAvailable() || process.env.OMU_REQUIRE_RAPIDOCR === '1') {
  try {
    checkText(await rapid.recognizeRapidText(image, { width, height }, AbortSignal.timeout(25_000)));
    console.log('Bundled RapidOCR inference OK');
  } finally {
    rapid.stopRapidOcr();
  }
} else {
  console.log('RapidOCR not installed, skipping inference');
}
if (['win32', 'darwin'].includes(process.platform)) {
  const lens = await import(pathToFileURL(join(root, 'dist', 'perception', 'iconlens.js')));
  const env = {};
  lens.useBundledIconLens(env);
  Object.assign(process.env, env);
  try {
    const scan = await lens.scanIcons(image, AbortSignal.timeout(20_000));
    assert.equal(scan.iconStatus, 'ok');
    console.log('Bundled IconLens inference OK');
  } finally {
    lens.stopIconLens();
  }
}
if (process.platform === 'darwin') {
  checkText(JSON.parse(execFileSync(join(root, 'dist', 'recognize-text'), [], { ...options, input: image })));
  console.log('Apple Vision OCR OK');
}

const electron = createRequire(new URL('../desktop/package.json', import.meta.url))('electron');
const temporaryProfile = await mkdtemp(join(tmpdir(), 'omu-workbench-smoke-'));
try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(electron, ['--user-data-dir=' + temporaryProfile, join(project, 'scripts', 'electron-smoke.cjs'), join(root, 'desktop')],
    { ...options, env, stdio: 'inherit' });
  console.log('Hidden Electron window, IPC, preload and renderer OK');
} finally {
  await rm(temporaryProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
