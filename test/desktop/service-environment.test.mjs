import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readServiceSettings, saveServiceSettings, serviceEnvironment } from '../../desktop/main/service/environment.mjs';

const secureStore = {
  async encryptStringAsync(value) { return Buffer.from(value).reverse(); },
  async decryptStringAsync(buffer) { return { result: buffer.reverse().toString() }; },
};
const defaults = {
  endpoint: '', model: '', contextTokens: undefined, hasKey: false, allowImages: false,
  modelFromEnv: false, imagesFromEnv: false, contextFromEnv: false, profilesFromEnv: false,
};
const provider = { endpoint: 'https://provider.example/v1', model: 'camera', allowImages: true };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-model-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, environment: {}, configure() {} };
}

test('the managed service inherits host tools and saved credentials without rewriting preferences', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-host-env-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'desktop-settings.json');
  const settings = JSON.stringify({
    endpoint: 'https://provider.example/v1/', model: 'saved-model', contextTokens: 1_000_000, keyRequired: true,
    cipher: Buffer.from('encrypted fixture').toString('base64'), team: 'ABCDE12345', bundle: 'com.example.wda',
  });
  await writeFile(path, settings);
  const secure = { async decryptStringAsync(buffer) {
    assert.equal(buffer.toString(), 'encrypted fixture');
    return { result: 'test-model-key' };
  } };
  const environment = { OMU_API_TOKEN: 'client-only', OMU_STATE_DIR: directory };
  const configure = (child) => { child.JAVA_HOME = join(directory, 'jdk'); };
  const child = await serviceEnvironment(secure, { environment, directory, configure });
  assert.deepEqual(child, {
    OMU_STATE_DIR: directory, JAVA_HOME: join(directory, 'jdk'), OMU_MODEL_BASE_URL: 'https://provider.example/v1',
    OMU_MODEL: 'saved-model', OMU_MODEL_KEY_ENV: 'OMU_DESKTOP_MODEL_KEY', OMU_DESKTOP_MODEL_KEY: 'test-model-key',
    OMU_MODEL_CONTEXT_TOKENS: '1000000',
    OMU_IOS_TEAM_ID: 'ABCDE12345', OMU_WDA_BUNDLE_ID: 'com.example.wda',
  });
  assert.deepEqual(environment, { OMU_API_TOKEN: 'client-only', OMU_STATE_DIR: directory });
  assert.equal(await readFile(path, 'utf8'), settings);

  let decryptions = 0;
  const locked = { async decryptStringAsync() { decryptions++; throw Error('locked'); } };
  const overrides = { ...environment, OMU_MODEL_PROFILES: '[]', OMU_IOS_XCCONFIG: 'owned.xcconfig' };
  const explicit = await serviceEnvironment(locked, { environment: overrides, directory, configure });
  assert.equal(decryptions, 0);
  assert.equal(explicit.OMU_MODEL_PROFILES, '[]');
  assert.equal(explicit.OMU_MODEL_CONTEXT_TOKENS, undefined);
  assert.equal(explicit.OMU_IOS_TEAM_ID, undefined);
  const fallback = await serviceEnvironment(locked, { environment, directory, configure });
  assert.equal(decryptions, 1);
  assert.equal(fallback.OMU_MODEL_BASE_URL, undefined);
  assert.equal(fallback.OMU_MODEL_CONTEXT_TOKENS, undefined);
  assert.equal(fallback.OMU_DESKTOP_MODEL_KEY, undefined);
});

test('service model settings preserve host fields and return only public fields across saves', async t => {
  const options = await fixture(t);
  const path = join(options.directory, 'desktop-settings.json');
  const original = { team: 'ABCDE12345', bundle: 'com.example.wda', useImages: true };
  await writeFile(path, JSON.stringify(original));
  // The former desktop chat preference does not grant server-wide permission.
  assert.deepEqual(await readServiceSettings(options), defaults);
  const settings = await saveServiceSettings(secureStore, {
    ...provider, endpoint: provider.endpoint + '/', key: 'private-value', contextTokens: 65536,
  }, options);
  assert.deepEqual(settings, { ...defaults, ...provider, hasKey: true, contextTokens: 65536 });
  assert.deepEqual(await readServiceSettings(options), settings);
  const text = await readFile(path, 'utf8');
  assert.ok(!text.includes('private-value'));
  const saved = JSON.parse(text);
  assert.deepEqual(saved, {
    ...original, ...provider, contextTokens: 65536, keyRequired: true,
    cipher: (await secureStore.encryptStringAsync('private-value')).toString('base64'),
  });

  await saveServiceSettings(secureStore, { ...settings, model: 'camera-2', key: '' }, options);
  const child = await serviceEnvironment(secureStore, { ...options, strict: true });
  assert.equal(child.OMU_MODEL_BASE_URL, provider.endpoint);
  assert.equal(child.OMU_MODEL, 'camera-2');
  assert.equal(child.OMU_MODEL_CONTEXT_TOKENS, '65536');
  assert.equal(child[child.OMU_MODEL_KEY_ENV], 'private-value');
  assert.equal(child.OMU_ALLOW_MODEL_IMAGES, 'true');
  assert.deepEqual(options.environment, {});

  for (const change of [{ clearKey: true }, { endpoint: 'https://provider.example/v2' }]) {
    await saveServiceSettings(secureStore, { ...provider, key: 'other-secret' }, options);
    const changed = await saveServiceSettings(secureStore, { ...provider, ...change }, options);
    assert.equal(changed.hasKey, false);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).cipher, undefined);
    assert.equal((await serviceEnvironment(secureStore, options)).OMU_DESKTOP_MODEL_KEY, undefined);
  }
});

test('automatic discovery can opt into images without a provider and respects host overrides', async t => {
  const options = await fixture(t);
  await saveServiceSettings(secureStore, { ...provider, key: 'old-key' }, options);
  const auto = await saveServiceSettings(secureStore, { endpoint: '', model: '', allowImages: true }, options);
  assert.deepEqual(auto, { ...defaults, allowImages: true });
  assert.deepEqual(await serviceEnvironment(secureStore, options), { OMU_ALLOW_MODEL_IMAGES: 'true' });
  options.environment.OMU_ALLOW_MODEL_IMAGES = 'false';
  assert.deepEqual(await readServiceSettings(options), { ...defaults, imagesFromEnv: true });
  await assert.rejects(saveServiceSettings(secureStore, auto, options), /MODEL_SETTINGS_FROM_ENV/);
  assert.deepEqual(await serviceEnvironment(secureStore, options), options.environment);
  await saveServiceSettings(secureStore, { ...provider, allowImages: false }, options);
  delete options.environment.OMU_ALLOW_MODEL_IMAGES;
  assert.equal((await readServiceSettings(options)).allowImages, false);
});

test('host model overrides cannot disclose secrets or inherit image permission from another model', async t => {
  const options = await fixture(t);
  const saved = await saveServiceSettings(secureStore, { ...provider, contextTokens: 32000, key: 'saved-key' }, options);
  options.environment = {
    OMU_MODEL: 'from-env', OMU_MODEL_BASE_URL: 'https://other.example/v1/',
    OMU_MODEL_KEY_ENV: 'TEST_OAUTH', TEST_OAUTH: 'host-secret', OMU_MODEL_CONTEXT_TOKENS: '100000',
  };
  const host = await readServiceSettings(options);
  assert.deepEqual(host, {
    ...defaults, endpoint: 'https://other.example/v1', model: 'from-env', hasKey: true,
    modelFromEnv: true, contextTokens: 100000, contextFromEnv: true,
  });
  await assert.rejects(saveServiceSettings(secureStore, { ...host, key: 'replacement' }, options), /MODEL_SETTINGS_FROM_ENV/);
  await saveServiceSettings(secureStore, { ...host, allowImages: true }, options);
  assert.deepEqual(await serviceEnvironment(secureStore, options), { ...options.environment, OMU_ALLOW_MODEL_IMAGES: 'true' });
  options.environment.OMU_MODEL = 'other';
  assert.equal((await serviceEnvironment(secureStore, options)).OMU_ALLOW_MODEL_IMAGES, undefined);
  options.environment.OMU_MODEL_PROFILES = '[{"id":"private-profile"}]';
  assert.deepEqual(await readServiceSettings(options), {
    ...defaults, modelFromEnv: true, contextFromEnv: true, imagesFromEnv: true, profilesFromEnv: true,
  });
  await assert.rejects(saveServiceSettings(secureStore, provider, options), /MODEL_SETTINGS_FROM_ENV/);
  const raw = await readFile(join(options.directory, 'desktop-settings.json'), 'utf8');
  assert.ok(!raw.includes('host-secret') && !raw.includes('private-profile'));
  options.environment = { OMU_MODEL_CONTEXT_TOKENS: '64000' };
  const overridden = await readServiceSettings(options);
  assert.deepEqual(overridden, { ...saved, contextTokens: 64000, contextFromEnv: true });
  await saveServiceSettings(secureStore, overridden, options);
  options.environment = {};
  assert.deepEqual(await readServiceSettings(options), saved);
});

test('invalid settings and unavailable credentials leave the previous configuration intact', async t => {
  const options = await fixture(t);
  const path = join(options.directory, 'desktop-settings.json');
  await saveServiceSettings(secureStore, { ...provider, key: 'test-key' }, options);
  const before = await readFile(path, 'utf8');
  for (const invalid of [
    { endpoint: 'http://public.example/v1' }, { endpoint: 'https://login:secret@host.example' },
    { endpoint: 'https://host.example?token=x' }, { endpoint: '' }, { model: '   ' },
    { contextTokens: 1536 }, { contextTokens: '10000' }, { key: 'a\nb' }, { key: 'secret', clearKey: true },
    { allowImages: 1 }, { clearKey: 'false' },
  ]) {
    await assert.rejects(saveServiceSettings(secureStore, { ...provider, ...invalid }, options), /INVALID_MODEL_SETTINGS/);
  }
  await assert.rejects(saveServiceSettings(secureStore, {
    ...provider, endpoint: 'https://api.deepseek.com',
  }, options), /MODEL_KEY_REQUIRED/);
  const locked = { async isAsyncEncryptionAvailable() { return false; }, ...secureStore };
  await assert.rejects(saveServiceSettings(locked, { ...provider, key: 'replacement' }, options), /MODEL_KEYCHAIN_UNAVAILABLE/);
  await assert.rejects(saveServiceSettings({}, provider, options), /MODEL_KEYCHAIN_UNAVAILABLE/);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await serviceEnvironment({}, options), {});
  await assert.rejects(serviceEnvironment({}, { ...options, strict: true }), /MODEL_KEYCHAIN_UNAVAILABLE/);
  await writeFile(path, JSON.stringify({ ...provider, endpoint: 'https://user:pass@example.org' }));
  await assert.rejects(readServiceSettings(options), /INVALID_MODEL_SETTINGS/);
  await writeFile(path, 'broken');
  await assert.rejects(saveServiceSettings(secureStore, provider, options), /INVALID_SETTINGS/);
  assert.equal(await readFile(path, 'utf8'), 'broken');
});
