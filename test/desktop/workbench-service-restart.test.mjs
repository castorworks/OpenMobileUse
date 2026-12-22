import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serviceEnvironment } from '../../desktop/main/service/environment.mjs';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { discoverLocalConnection } from '../../dist/service/local-connection.js';

test('saving a local model restarts the managed service and refreshes screenshot permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omu-workbench-restart-'));
  const stateDir = join(root, 'api');
  const previous = Object.entries(process.env).filter(([name]) => /^(OMU_|DEEPSEEK_API_KEY$)/i.test(name));
  for (const [name] of previous) delete process.env[name];
  process.env.OMU_STATE_DIR = root;
  const children = new Set();
  const bench = new Workbench(() => {}, {
    secure: {
      async encryptStringAsync(value) { return Buffer.from(value).reverse(); },
      async decryptStringAsync(value) { return { result: Buffer.from(value).reverse().toString() }; },
    },
    localServiceOptions: {
      stateDir,
      // Exercise the real settings loader, but don't discover the host's phones or tools.
      serviceEnvironment: (secure, options) => serviceEnvironment(secure, {
        ...options,
        environment: { OMU_STATE_DIR: root, OMU_UI_VENUS_DIR: root, PATH: root,
          ADB_PATH: 'missing-adb', HDC_PATH: 'missing-hdc' },
        configure: () => {},
      }),
      spawn(node, args, options) {
        const child = spawn(node, args, { ...options, detached: false });
        children.add(child);
        child.once('close', () => children.delete(child));
        return child;
      },
    },
  });
  t.after(async () => {
    delete process.env.OMU_STATE_DIR;
    Object.assign(process.env, Object.fromEntries(previous));
    await bench.shutdown();
    // Workbench shutdown deliberately leaves the daemon alive. Reap only this test's children.
    for (const child of children) {
      child.ref();
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const endpoint = 'http://127.0.0.1:11434/v1';
  // Discovery must not launch a process, even when vision is enabled.
  await mkdir(join(root, 'llama'));
  const server = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  for (const file of [join('llama', server), 'UI-Venus-1.5-2B.Q4_K_M.gguf', 'UI-Venus-1.5-2B.mmproj-Q8_0.gguf'])
    await writeFile(join(root, file), 'discovery fixture');
  await writeFile(join(root, 'desktop-settings.json'), JSON.stringify({ endpoint, model: 'before' }));
  await bench.preferences.load();
  await bench.ensureConnection();
  await bench.diagnoseService();
  const first = await discoverLocalConnection(stateDir);
  assert.ok(first);
  const { token } = bench.preferences.clientConfig();
  assert.deepEqual(bench.config().modelProfiles, [{ id: 'default', allowsImages: false }]);
  assert.equal((await bench.serviceSettings()).model, 'before');

  const config = await bench.saveSettings({
    mode: 'local', model: '', useImages: true,
    service: { endpoint, model: 'example', contextTokens: 8192, key: '', clearKey: false, allowImages: true },
  });
  const next = await discoverLocalConnection(stateDir);
  assert.ok(next);
  assert.notEqual(next.instanceId, first.instanceId);
  assert.equal(config.endpoint, next.url);
  assert.equal(config.connectionStatus, 'online');
  assert.equal(config.useImages, true);
  assert.equal(bench.preferences.clientConfig().token, token);
  assert.deepEqual(config.modelProfiles, [{ id: 'default', allowsImages: true, locatorProfile: 'UI-Venus-1.5-2B' }]);
  const capabilities = await bench.context().api.json('/api/capabilities');
  assert.deepEqual(capabilities.modelProfiles, config.modelProfiles);
  const saved = await bench.serviceSettings();
  assert.equal(saved.model, 'example');
  assert.equal(saved.contextTokens, 8192);
  assert.equal(saved.allowImages, true);

  await bench.preferences.load();
  assert.equal(bench.config().useImages, true);
  assert.deepEqual(bench.preferences.clientConfig(), { baseURL: next.url, stateDirectory: stateDir, token });
});
