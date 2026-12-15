import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { recognizePortableText } from '../dist/screen-text.js';

const root = fileURLToPath(new URL('../', import.meta.url));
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
if (process.platform === 'darwin') {
  checkText(JSON.parse(execFileSync(join(root, 'dist', 'recognize-text'), [], { ...options, input: image })));
  console.log('Apple Vision OCR OK');
}

const electron = createRequire(new URL('../desktop/package.json', import.meta.url))('electron');
const temporaryProfile = await mkdtemp(join(tmpdir(), 'omu-workbench-smoke-'));
try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(electron, ['--user-data-dir=' + temporaryProfile, join(root, 'scripts', 'electron-smoke.cjs')],
    { ...options, env, stdio: 'inherit' });
  console.log('Hidden Electron renderer and preload OK');
} finally {
  await rm(temporaryProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
