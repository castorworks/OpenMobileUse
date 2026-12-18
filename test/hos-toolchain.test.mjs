import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hosSdkPath, hosToolchain } from '../dist/service/devices/hos-toolchain.js';
import { hasHosSdk, installHosSdk } from '../dist/service/devices/hos-sdk.js';

const exe = name => process.platform === 'win32' ? name + '.exe' : name;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'omu hos '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ['HDC_PATH', 'HOSCRCPY_JAR', 'HOSCRCPY_JAVA', 'JAVA_HOME', 'PATH', 'OMU_STATE_DIR']) {
    const old = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  function install(...segments) {
    const path = join(root, ...segments);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'fixture', { mode: 0o755 });
    return path;
  }
  const jar = install('SDK', 'hosScrcpy.jar');
  const hdc = install('sdk', 'default', 'openharmony', 'toolchains', exe('hdc'));
  Object.assign(process.env, { HOSCRCPY_JAR: jar, HDC_PATH: hdc, OMU_STATE_DIR: root });
  return { root, install, jar, hdc };
}

test('DevEco JBR layouts resolve the standalone SDK and the packaged Java helper', t => {
  const { install, jar, hdc } = fixture(t);
  assert.equal(hosSdkPath, join(homedir(), '.openmobileuse', 'harmony', 'hosScrcpy-1.0.20-beta.jar'));
  install('plugins', 'harmony', 'lib', 'hosScrcpy-old.jar');
  const helper = fileURLToPath(new URL('../dist/service/devices/hos/HosPreview.java', import.meta.url));
  assert.deepEqual(readFileSync(helper), readFileSync(new URL('../src/service/devices/hos/HosPreview.java', import.meta.url)));
  for (const segments of [['jbr'], ['jbr', 'Contents', 'Home']]) {
    const java = install(...segments, 'bin', exe('java'));
    const tools = hosToolchain();
    assert.equal(tools.executable, java);
    assert.equal(tools.hdc, hdc);
    assert.deepEqual(tools.args.slice(-3), ['-cp', jar, helper]);
  }
  const override = install('Other JDK', 'bin', exe('java'));
  process.env.HOSCRCPY_JAVA = override;
  assert.equal(hosToolchain().executable, override);
});

test('Standalone HDC uses JAVA_HOME or a quoted PATH entry without shell expansion', t => {
  const { root, install } = fixture(t);
  process.env.HDC_PATH = install('bin', exe('hdc'));
  const java = install('local jdk', 'bin', exe('java'));
  process.env.PATH = ['', 'relative', '"' + dirname(java) + '"'].join(delimiter);
  assert.equal(hosToolchain().executable, java);
  const homeJava = install('preferred jdk', 'bin', exe('java'));
  process.env.JAVA_HOME = join(root, 'preferred jdk');
  assert.equal(hosToolchain().executable, homeJava);
});

test('Missing tools, unsafe classpaths and directories leave screenshot fallback available', t => {
  const { root, install, jar } = fixture(t);
  assert.equal(hosToolchain(), undefined);
  process.env.HOSCRCPY_JAVA = install('jdk', 'bin', exe('java'));
  const folder = join(root, 'directory.jar');
  mkdirSync(folder);
  for (const bad of [folder, 'relative.jar', install('a' + delimiter + 'b.jar'), install('sdk.zip')]) {
    process.env.HOSCRCPY_JAR = bad;
    assert.equal(hosToolchain(), undefined);
  }
  process.env.HOSCRCPY_JAR = jar;
  process.env.HDC_PATH = join(root, 'missing', exe('hdc'));
  assert.equal(hosToolchain(), undefined);
});

test('Setup respects a local SDK and never downloads over an invalid override', async t => {
  const { root } = fixture(t);
  const download = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  assert.equal(hasHosSdk(), true);
  await installHosSdk();
  process.env.HOSCRCPY_JAR = join(root, 'unavailable.jar');
  assert.equal(hasHosSdk(), false);
  await assert.rejects(installHosSdk(), /INVALID_HOSCRCPY_JAR/);
  assert.equal(download.mock.callCount(), 0);
});
