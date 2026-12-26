import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Skip installation only. Leave preinstalled and explicitly configured runtimes usable.
if (process.env.OMU_SKIP_ICONLENS_INSTALL === '1') {
  console.log('Skipping IconLens installation (OMU_SKIP_ICONLENS_INSTALL=1)');
  process.exit(0);
}

// A relocatable CPython distribution. Nothing is installed into the host Python.
const hosts = {
  'win32-x64': ['x86_64-pc-windows-msvc', '7c5ef9e80b5a1f1b69eff0761b98d9b9892d6bba317a0dbf92e8259ea939a2e9'],
  'darwin-arm64': ['aarch64-apple-darwin', 'e6015b4a1e74d1bcc70f6117ca22d5c5c778b393e4b9d6fef1000fc3f016b6bc'],
  'darwin-x64': ['x86_64-apple-darwin', 'e494d718ea2b98b720f15f1e150ec5d440cf26efc36c38cac1203b173608efab'],
};
const host = process.platform + '-' + process.arch;
if (!hosts[host]) {
  console.warn('No bundled IconLens runtime for ' + host);
  process.exit(0);
}
const [triple, digest] = hosts[host];
const project = fileURLToPath(new URL('../', import.meta.url));
const root = join(project, 'runtime');
const target = join(root, 'iconlens');
const cache = join(homedir(), '.cache', 'openmobileuse', 'build');
const python = process.platform === 'win32' ? 'python.exe' : 'bin/python3.11';
const version = '1.0.0-4-' + host;
const release = 'https://github.com/castorworks/icon-lens/releases/download/v1.0.0/';
const run = (file, args) => execFileSync(file, args, { stdio: 'inherit', windowsHide: true, timeout: 300_000 });
async function verified(file, expected) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return hash.digest('hex') === expected;
}
async function asset(base, name, expected) {
  const file = join(cache, name);
  if (await verified(file, expected)) return file;
  const temp = file + '.' + randomUUID();
  try {
    run('curl', ['-fsSL', '--connect-timeout', '10', '--max-time', '220', '--retry', '1',
      '--retry-max-time', '240', '-o', temp, base + encodeURIComponent(name)]);
    if (!await verified(temp, expected)) throw Error('Checksum mismatch for ' + name);
    await rename(temp, file);
    return file;
  } finally {
    await rm(temp, { force: true });
  }
}

const required = ['python/' + python, 'models/detector.onnx', 'models/encoder.onnx', 'models/features.npz',
  'models/index.npz', 'models/ranking.json'];
async function installed() {
  if (await readFile(join(target, 'version'), 'utf8').catch(() => '') !== version) return false;
  const files = await Promise.all(required.map(name => stat(join(target, name)).catch(() => undefined)));
  return files.every(file => file?.isFile() && file.size);
}
if (await installed()) process.exit(0);
await mkdir(root, { recursive: true });
await mkdir(cache, { recursive: true });
const stage = await mkdtemp(join(root, '.install-'));
try {
  const archive = await asset('https://github.com/astral-sh/python-build-standalone/releases/download/20250818/',
    'cpython-3.11.13+20250818-' + triple + '-install_only_stripped.tar.gz', digest);
  const sdk = await asset(release, 'castorworks_iconlens-1.0.0-4-py3-none-any.whl',
    'ad853a0d71e5cac195d4576183a8b4e240e32d19f39f1b9d8987c974b6ef98e5');
  const models = await asset(release, 'iconlens-onnx-v1.0.0.zip',
    '74ce2d2364eed27defe3f768a227098948c457366dc562d71db7a80a559cb870');
  run('tar', ['-xf', archive, '-C', stage]);
  const exe = join(stage, 'python', python);
  // Use CPU wheels on both platforms, including Windows hosts without CUDA.
  run(exe, ['-I', '-B', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-input',
    '--only-binary=:all:', '--no-compile', '--no-warn-script-location', '--timeout', '30', '--retries', '2', 'numpy==2.2.6',
    'pillow==11.3.0', 'opencv-python-headless==4.12.0.88', 'onnxruntime==1.23.2']);
  run(exe, ['-I', '-B', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check',
    '--no-input', '--no-index', '--no-compile', '--no-deps', sdk]);
  run(exe, ['-I', '-B', '-m', 'zipfile', '-e', models, join(stage, 'models')]);
  run(exe, ['-I', '-B', '-c', 'import sys; from iconlens import IconLens; print(IconLens(sys.argv[1]).device)', join(stage, 'models')]);
  await writeFile(join(stage, 'version'), version);
  const previous = join(root, '.previous-' + randomUUID());
  const replacing = await rename(target, previous).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  try { await rename(stage, target); }
  catch (error) {
    if (replacing) await rename(previous, target);
    throw error;
  }
  if (replacing) await rm(previous, { recursive: true, force: true });
  console.log('Installed IconLens ' + version);
} finally {
  await rm(stage, { recursive: true, force: true });
}
