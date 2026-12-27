import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiError } from '../../dist/api/client.js';
import { serviceVersion } from '../../dist/service/version.js';
import { Preferences } from '../../desktop/main/preferences/preferences.mjs';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

const fallbackAddress = 'http://127.0.0.1:18765';
const autoAddress = 'http://127.0.0.1:20210';
const nextAddress = 'http://127.0.0.1:20211';
const autoToken = 'local-fixture-token';
const manualToken = 'manual-fixture-token';
const privateKeys = [
  'OMU_STATE_DIR', 'OMU_API_URL', 'OMU_API_TOKEN', 'OMU_MODEL', 'OMU_MODEL_BASE_URL', 'OMU_MODEL_KEY_ENV',
  'OMU_MODEL_CONTEXT_TOKENS', 'OMU_ALLOW_MODEL_IMAGES', 'OMU_MODEL_PROFILES', 'DEEPSEEK_API_KEY',
];
const tokenStore = {
  async encryptStringAsync(value) { return Buffer.from(Array.from(Buffer.from(value), (byte) => byte ^ 73)); },
  async decryptStringAsync(value) { return { result: Buffer.from(value.map((byte) => byte ^ 73)).toString() }; },
};

async function settingsDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-workbench-connection-'));
  const previous = Object.fromEntries(privateKeys.map((key) => [key, process.env[key]]));
  for (const key of privateKeys) delete process.env[key];
  process.env.OMU_STATE_DIR = directory;
  t.after(async () => {
    for (const key of privateKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, filename: join(directory, 'desktop-api-settings.json') };
}

test('Desktop defaults to automatic local mode and remembers separate encrypted endpoint credentials', async (t) => {
  const { directory, filename } = await settingsDir(t);
  const stateDirectory = join(directory, 'api');
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  assert.equal(prefs.config().mode, 'local');
  assert.equal(prefs.config().needsKey, false);
  assert.equal(prefs.config().model, '');
  assert.deepEqual(prefs.clientConfig(), { baseURL: fallbackAddress, token: '', stateDirectory: undefined });
  await prefs.configureLocal({ baseURL: autoAddress, token: autoToken, stateDirectory });
  const reopened = new Preferences(tokenStore);
  await reopened.load();
  assert.deepEqual(reopened.clientConfig(), { baseURL: autoAddress, token: autoToken, stateDirectory });

  await reopened.save({ mode: 'custom', endpoint: fallbackAddress, key: manualToken, model: 'manual-model' });
  const manual = new Preferences(tokenStore);
  await manual.load();
  assert.equal(manual.config().mode, 'custom');
  assert.equal(manual.config().local, true);
  assert.equal(manual.clientConfig().token, manualToken);
  await manual.save({ mode: 'local' });
  assert.deepEqual(manual.clientConfig(), { baseURL: autoAddress, token: autoToken, stateDirectory });
  assert.equal(manual.config().customHasKey, true);
  const saved = await readFile(filename, 'utf8');
  assert.ok(!saved.includes(autoToken) && !saved.includes(manualToken));
  assert.equal(JSON.parse(saved).mode, 'local');
});

test('local maintenance never decrypts custom credentials or changes the saved configuration', async t => {
  const { directory, filename } = await settingsDir(t);
  const stateDirectory = join(directory, 'api');
  const local = { endpoint: autoAddress, stateDirectory,
    cipher: (await tokenStore.encryptStringAsync(autoToken)).toString('base64') };
  const custom = { endpoint: 'https://custom.example',
    cipher: (await tokenStore.encryptStringAsync(manualToken)).toString('base64') };
  const settings = JSON.stringify({ mode: 'local', local, custom });
  await writeFile(filename, settings);
  const seen = [];
  const secure = {
    async decryptStringAsync(value) {
      seen.push(value.toString('base64'));
      return tokenStore.decryptStringAsync(value);
    },
  };
  const prefs = new Preferences(secure);
  await prefs.load({ localOnly: true });
  assert.deepEqual(prefs.clientConfig(), { baseURL: autoAddress, token: autoToken, stateDirectory });
  assert.equal(await readFile(filename, 'utf8'), settings);
  process.env.OMU_API_URL = autoAddress;
  await assert.rejects(new Preferences(secure).load({ localOnly: true }), /LOCAL_SERVICE_NOT_MANAGED/);
  delete process.env.OMU_API_URL;
  await writeFile(filename, JSON.stringify({ mode: 'custom', local, custom }));
  await assert.rejects(new Preferences(secure).load({ localOnly: true }), /LOCAL_SERVICE_NOT_MANAGED/);
  assert.deepEqual(seen, [local.cipher]);
});

test('Desktop display language starts with the system locale and survives connection settings writes', async (t) => {
  const { filename } = await settingsDir(t);
  await writeFile(filename, JSON.stringify({ endpoint: 'https://old.example', model: 'legacy' }));
  const chineseSystem = new Preferences(tokenStore, 'zh-TW');
  await chineseSystem.load();
  assert.equal(chineseSystem.config().language, 'zh-CN');
  const prefs = new Preferences(tokenStore, 'en-US');
  await prefs.load();
  assert.equal(prefs.config().language, 'en');
  assert.equal(prefs.config().model, 'legacy');
  await assert.rejects(async () => prefs.saveLanguage('invalid'), /INVALID/);

  await Promise.all([
    prefs.saveLanguage('zh-CN'),
    prefs.save({ mode: 'custom', endpoint: fallbackAddress, model: 'manual', key: manualToken }),
  ]);
  const reopened = new Preferences(tokenStore, 'en-GB');
  await reopened.load();
  assert.equal(reopened.config().language, 'zh-CN');
  assert.equal(reopened.config().model, 'manual');
  assert.equal(reopened.clientConfig().token, manualToken);

  await reopened.saveLanguage('en');
  const reopenedAgain = new Preferences(tokenStore, 'zh-TW');
  await reopenedAgain.load();
  assert.equal(reopenedAgain.config().language, 'en');
  assert.equal(reopenedAgain.clientConfig().token, manualToken);
});

test('Explicit environment and previously saved addresses remain manual, including localhost', async (t) => {
  const { filename } = await settingsDir(t);
  await writeFile(filename, JSON.stringify({ endpoint: 'https://old.example', model: 'legacy' }));
  const legacy = new Preferences(tokenStore);
  await legacy.load();
  assert.equal(legacy.config().mode, 'custom');
  assert.equal(legacy.config().needsKey, true);
  assert.equal(legacy.clientConfig().baseURL, 'https://old.example');
  process.env.OMU_API_URL = fallbackAddress;
  process.env.OMU_API_TOKEN = manualToken;
  const manual = new Preferences(tokenStore);
  await manual.load();
  assert.equal(process.env.OMU_API_TOKEN, undefined);
  const bench = new Workbench(() => {}, {
    preferences: manual,
    ensureLocalService: () => assert.fail('manual local addresses must never start the daemon'),
    createClient: ({ token, baseURL }) => ({
      async json(path) {
        assert.equal(token, manualToken);
        assert.equal(baseURL, fallbackAddress);
        if (path.startsWith('/api/devices?')) return { items: [] };
        return { drivers: [], modelProfiles: [] };
      },
    }),
  });
  t.after(() => bench.shutdown());
  await bench.devices();
  await bench.checkLocal();
  assert.equal(bench.config().mode, 'custom');
  assert.equal(bench.config().connectionStatus, 'online');
  assert.equal(bench.config().serviceWarning, undefined);
  await assert.rejects(bench.serviceSettings(), /LOCAL_SERVICE_NOT_MANAGED/);
  for (const mode of ['local', 'custom'])
    await assert.rejects(bench.saveSettings({ mode, service: {} }), /LOCAL_SERVICE_NOT_MANAGED/);
  assert.equal(bench.config().mode, 'custom');
});

test('a busy settings restart keeps the current client and permissions until a successful retry', async t => {
  const { directory } = await settingsDir(t);
  const phases = [];
  let busy = true;
  const original = {
    baseURL: autoAddress, token: autoToken, stateDirectory: join(directory, 'api'), instanceId: 'first',
    capabilities: { ...serviceVersion, desktopManaged: true, modelProfiles: [{ id: 'ollama', allowsImages: false }] },
  };
  const bench = new Workbench(event => phases.push(event), {
    secure: tokenStore,
    ensureLocalService: async () => original,
    async restartLocalService(prefs, { instanceId, beforeRestart, onRestart }) {
      assert.equal(instanceId, original.instanceId);
      await beforeRestart();
      if (busy) throw Error('LOCAL_SERVICE_BUSY');
      onRestart();
      return {
        ...original, instanceId: 'second', baseURL: nextAddress,
        capabilities: { ...original.capabilities, modelProfiles: [{ id: 'default', allowsImages: true }] },
      };
    },
  });
  t.after(() => bench.shutdown());
  await bench.preferences.load();
  await bench.ensureConnection();
  await bench.saveSettings({ mode: 'local', model: 'ollama' });
  const previous = bench.context().api;
  phases.length = 0;
  const service = { endpoint: 'https://models.example/v1', model: 'vision', allowImages: true };
  const settings = { mode: 'local', model: 'ollama', useImages: true, service };
  await assert.rejects(bench.saveSettings({ ...settings, service: { ...service, endpoint: '' } }), /INVALID_MODEL_SETTINGS/);
  assert.equal((await bench.serviceSettings()).model, '');
  const attempt = bench.saveSettings(settings);
  await assert.rejects(bench.saveSettings(settings), /^Error: LOCAL_SERVICE_BUSY$/);
  await assert.rejects(attempt, /SERVICE_SETTINGS_SAVED_BUSY/);
  assert.equal((await bench.serviceSettings()).model, service.model);
  assert.equal(bench.context().api, previous);
  assert.equal(bench.config().useImages, false);
  assert.equal(bench.config().model, 'ollama');
  assert.deepEqual(phases, []);
  busy = false;
  const updated = await bench.saveSettings(settings);
  assert.equal(updated.useImages, true);
  assert.equal(updated.model, '');
  assert.equal(updated.endpoint, nextAddress);
  assert.notEqual(bench.context().api, previous);
  assert.deepEqual(phases.map(event => event.config.connectionStatus), ['connecting', 'online']);
  assert.equal(phases.at(-1).reconnected, true);
  assert.equal(phases.at(-1).config.useImages, true);
});

test('a discovered model without vision cannot enable screenshots after a restart', async t => {
  const { directory } = await settingsDir(t);
  const service = {
    baseURL: autoAddress, token: autoToken, stateDirectory: join(directory, 'api'),
    capabilities: { ...serviceVersion, desktopManaged: true, modelProfiles: [{ id: 'ollama', allowsImages: false }] },
  };
  const bench = new Workbench(() => {}, {
    secure: tokenStore,
    ensureLocalService: async () => service,
    async restartLocalService(_prefs, { beforeRestart, onRestart }) {
      await beforeRestart();
      onRestart();
      return { ...service, baseURL: nextAddress };
    },
  });
  t.after(() => bench.shutdown());
  await bench.preferences.load();
  const updated = await bench.saveSettings({
    mode: 'local', model: '', useImages: true, service: { endpoint: '', model: '', allowImages: true },
  });
  assert.equal((await bench.serviceSettings()).allowImages, true);
  assert.equal(updated.useImages, false);
  await bench.preferences.load();
  assert.equal(bench.config().useImages, false);
});

test('Automatic services report build skew without disconnecting, and clear the warning after an upgrade', async t => {
  const { directory } = await settingsDir(t);
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  let version = {};
  const warnings = [];
  const bench = new Workbench(event => {
    if (event.type === 'connection') warnings.push(event.config.serviceWarning);
  }, {
    preferences: prefs,
    ensureLocalService: async () => ({ baseURL: autoAddress, token: autoToken, stateDirectory: join(directory, 'api') }),
    createClient: () => ({
      async json(path) {
        if (path.startsWith('/api/devices?')) return { items: [] };
        return { ...version, drivers: [], modelProfiles: [] };
      },
    }),
  });
  t.after(() => bench.shutdown());
  await bench.devices();
  assert.equal(warnings.at(-1), 'SERVICE_VERSION_UNKNOWN');
  version = { ...serviceVersion, buildId: 'old-build' };
  await bench.devices();
  assert.equal(warnings.at(-1), 'SERVICE_BUILD_MISMATCH');
  assert.equal(bench.config().connectionStatus, 'online');
  version = { ...serviceVersion, protocolVersion: 50 };
  const checks = await bench.diagnoseService();
  assert.equal(warnings.at(-1), 'SERVICE_PROTOCOL_MISMATCH');
  assert.ok(checks.some(check => check.status === 'SERVICE_PROTOCOL_MISMATCH'));
  version = serviceVersion;
  await bench.devices();
  assert.equal(warnings.at(-1), undefined);
  assert.equal(bench.config().connectionStatus, 'online');
});

test('An unavailable keychain keeps the automatic credential in memory alone', async (t) => {
  const { filename } = await settingsDir(t);
  const prefs = new Preferences({
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => assert.fail('the vault is unavailable'),
  });
  await prefs.load();
  await prefs.configureLocal({ baseURL: autoAddress, token: autoToken });
  assert.equal(prefs.clientConfig().token, autoToken);
  assert.equal(prefs.config().storageWarning, 'KEYCHAIN_UNAVAILABLE');
  const saved = await readFile(filename, 'utf8');
  assert.ok(!saved.includes(autoToken));
  assert.equal(JSON.parse(saved).local.cipher, undefined);
});

test('switching to a custom connection cancels an in-flight upgrade check', async t => {
  const { directory } = await settingsDir(t);
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  const started = Promise.withResolvers();
  const stateDirectory = join(directory, 'api');
  const pendingUpgrade = { directory: stateDirectory, url: autoAddress, instanceId: 'old' };
  let attempts = 0;
  const bench = new Workbench(() => {}, {
    preferences: prefs,
    async ensureLocalService(_preferences, { signal, upgradeTarget }) {
      if (++attempts === 1) return { baseURL: autoAddress, token: autoToken, stateDirectory, pendingUpgrade };
      assert.equal(upgradeTarget, pendingUpgrade);
      started.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    },
  });
  t.after(() => bench.shutdown());
  await bench.checkLocal();
  assert.equal(bench.config().serviceWarning, 'SERVICE_UPGRADE_PENDING');
  const retry = bench.checkLocal();
  await started.promise;
  await bench.saveSettings({ mode: 'custom', endpoint: fallbackAddress, key: manualToken });
  await retry;
  await bench.checkLocal();
  assert.equal(attempts, 2);
  assert.equal(prefs.clientConfig().baseURL, fallbackAddress);
  assert.equal(bench.config().serviceWarning, undefined);
  assert.equal(bench.config().connectionStatus, 'idle');
});

test('Automatic startup coalesces requests and recovers a crashed service without closing the workbench', async (t) => {
  const { directory } = await settingsDir(t);
  const stateDirectory = join(directory, 'api');
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  const phases = [];
  let starts = 0;
  let connectedAddress = autoAddress;
  const bench = new Workbench((event) => phases.push(event), {
    preferences: prefs,
    ensureLocalService: async (settings, options) => {
      assert.equal(options.secure, tokenStore);
      assert.ok(!options.signal.aborted);
      assert.equal(options.allowUpgrade, starts === 0);
      if (++starts === 2) assert.equal(settings.clientConfig().stateDirectory, stateDirectory);
      return { baseURL: connectedAddress, token: autoToken, stateDirectory };
    },
    createClient: ({ baseURL }) => ({
      async json(path) {
        if (baseURL !== connectedAddress) throw new ApiError('API_UNREACHABLE', 0);
        if (path === '/readyz') return { status: 'ok' };
        if (path.startsWith('/api/devices?')) return { items: [] };
        return { drivers: [], modelProfiles: [] };
      },
    }),
  });
  t.after(() => bench.shutdown());
  await Promise.all([bench.devices(), bench.devices()]);
  assert.equal(starts, 1);
  await bench.checkLocal();
  assert.equal(starts, 1);
  connectedAddress = nextAddress;
  await bench.checkLocal();
  assert.equal(starts, 2);
  assert.equal(prefs.clientConfig().baseURL, nextAddress);
  assert.equal(bench.config().connectionStatus, 'online');
  assert.ok(phases.some((event) => event.reconnected));
});

test('An active Desktop watcher follows the accepted run on the recovered local port', async (t) => {
  const { directory } = await settingsDir(t);
  const stateDirectory = join(directory, 'api');
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  const at = '2026-11-25T10:00:00Z';
  const run = { id: 'accepted-run', deviceId: 'device', kind: 'chat', status: 'running', createdAt: at, artifacts: [] };
  const recorded = [];
  const resumed = [];
  let submitted = 0;
  let starts = 0;
  const bench = new Workbench((event) => {
    if (event.type === 'run') recorded.push(event.record);
  }, {
    preferences: prefs,
    ensureLocalService: async () => ({
      baseURL: starts++ ? nextAddress : autoAddress, token: autoToken, stateDirectory,
    }),
    createClient: ({ baseURL }) => ({
      async json(path) {
        if (path.startsWith('/api/devices?')) return { items: [] };
        if (path === '/api/capabilities') return { drivers: [], modelProfiles: [] };
        assert.equal(path.split('?')[0], '/api/runs/' + run.id + '/events');
        if (baseURL === autoAddress) return { items: [] };
        resumed.push(path);
        return { items: [{ sequence: 3, type: 'run.progress', at, data: { name: 'Recovered' } }] };
      },
      async submitRun() { submitted++; assert.equal(baseURL, autoAddress); return run; },
      async getRun(id) {
        assert.equal(id, run.id);
        return baseURL === autoAddress ? run : { ...run, status: 'succeeded', result: { answer: 'Done.' } };
      },
      async *events() {
        assert.equal(baseURL, autoAddress);
        yield { sequence: 2, type: 'run.progress', at, data: { name: 'Started' } };
        throw new ApiError('API_UNREACHABLE', 0);
      },
    }),
  });
  t.after(() => bench.shutdown());
  await bench.devices();
  const id = await bench.start('device', 'chat', { message: 'Test' });
  await bench.watchers.get(id)?.done;
  assert.equal(submitted, 1);
  assert.equal(starts, 2);
  assert.match(resumed[0], /after=2$/);
  assert.equal(recorded.at(-1).result.answer, 'Done.');
  assert.deepEqual(recorded.at(-1).events.map((entry) => entry.name), ['Started', 'Recovered']);
});

test('A failed automatic launch remains diagnosable and can be retried in the same session', async (t) => {
  await settingsDir(t);
  const prefs = new Preferences(tokenStore);
  await prefs.load();
  let ready = false;
  const bench = new Workbench(() => {}, {
    preferences: prefs,
    ensureLocalService: async () => {
      if (!ready) throw Error('LOCAL_SERVICE_START_FAILED');
      return { baseURL: autoAddress, token: autoToken };
    },
    createClient: () => ({
      async json(path) {
        if (!ready) throw new ApiError('API_UNREACHABLE', 0);
        if (path.startsWith('/api/devices?')) return { items: [] };
        return { drivers: [], modelProfiles: [] };
      },
    }),
  });
  t.after(() => bench.shutdown());
  await assert.rejects(bench.devices(), { message: 'LOCAL_SERVICE_START_FAILED' });
  assert.equal(bench.config().connectionStatus, 'offline');
  const checks = await bench.diagnoseService();
  assert.equal(checks[0].status, 'API_UNREACHABLE');
  ready = true;
  await bench.devices();
  assert.equal(bench.config().connectionStatus, 'online');
});
