import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { ensureLocalService, reloadLocalBuild, restartLocalService } from '../../desktop/main/service/local-service.mjs';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { publishLocalConnection } from '../../dist/service/local-connection.js';
import { serviceVersion, serviceVersionWarning } from '../../dist/service/version.js';

const instanceId = '2cc20d06-e86d-48d2-ae17-6b38ed87ab76';
const differentInstance = '39ca0140-62a3-42b9-acfb-e3ad2511a598';
const current = 'http://127.0.0.1:29827';
const outdated = 'http://127.0.0.1:18765';
const preferences = (config = {}) => ({ clientConfig: () => config });
const health = (instance = instanceId) => Response.json({ status: 'ok' }, { headers: { 'X-OMU-Instance': instance } });

async function state(t) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-local-service-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

const publish = (directory, url = current, id = instanceId) => publishLocalConnection(directory, url, id);

test('a cached local token is reused with a verified instance on a new port', async (t) => {
  const stateDir = await state(t);
  await publish(stateDir);
  const calls = [];
  const result = await ensureLocalService(
    preferences({ baseURL: outdated, token: 'saved-token', stateDirectory: stateDir }),
    {
      stateDir,
      fetch: async (url, { headers, redirect }) => {
        assert.equal(url.origin, current);
        assert.equal(redirect, 'error');
        calls.push([url.pathname, headers?.Authorization]);
        return url.pathname === '/healthz' ? health() : Response.json({});
      },
      spawn: () => assert.fail('verified service already running'),
      execFile: () => assert.fail('cached local token is valid'),
    },
  );
  assert.deepEqual(result, { baseURL: current, token: 'saved-token', stateDirectory: stateDir, instanceId, capabilities: {} });
  assert.deepEqual(calls, [['/healthz', undefined], ['/api/capabilities', 'Bearer saved-token']]);
});

test('concurrent callers launch one detached daemon on a free port and issue one local token', async (t) => {
  const stateDir = await state(t);
  await publish(stateDir, outdated);
  const calls = [];
  let spawned = 0, unreferenced = 0, issued = 0;
  let published;
  const options = {
    stateDir,
    timeoutMs: 2000,
    serviceEnvironment: async () => ({ OMU_API_TOKEN: 'not-for-daemon', JAVA_HOME: 'fixture-jdk' }),
    fetch: async (url, { headers, redirect }) => {
      assert.equal(redirect, 'error');
      calls.push([url.origin, url.pathname, headers?.Authorization]);
      if (url.pathname === '/healthz') return health(url.origin === current ? instanceId : differentInstance);
      return Response.json({});
    },
    spawn(node, [entry, ...args], { detached, windowsHide, stdio, env }) {
      spawned++;
      assert.equal(node, process.execPath);
      assert.ok(isAbsolute(entry));
      assert.deepEqual(args, ['serve', '--host', '127.0.0.1', '--port', '0', '--state-dir', stateDir]);
      assert.equal(detached, true);
      assert.equal(windowsHide, true);
      assert.equal(stdio[0], 'ignore');
      assert.ok(Number.isInteger(stdio[1]));
      assert.equal(stdio[1], stdio[2]);
      assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(env.OMU_API_TOKEN, undefined);
      assert.equal(env.JAVA_HOME, 'fixture-jdk');
      published = publish(stateDir);
      const child = new EventEmitter();
      child.unref = () => { unreferenced++; };
      return child;
    },
    async execFile(node, [entry, ...args], { env }) {
      issued++;
      assert.equal(node, process.execPath);
      assert.ok(isAbsolute(entry));
      assert.deepEqual(args, ['auth', 'token', 'create', '--subject', 'desktop-local', '--state-dir', stateDir]);
      assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(env.OMU_API_TOKEN, undefined);
      assert.equal(env.DEEPSEEK_API_KEY, undefined);
      return { stdout: JSON.stringify({ token: 'fresh-token' }) };
    },
  };
  const controller = new AbortController();
  const abortable = ensureLocalService(preferences({ token: 'must-not-send' }), { ...options, signal: controller.signal });
  const stable = ensureLocalService(preferences(), options);
  controller.abort(Error('CANCELLED'));
  await assert.rejects(abortable, { message: 'CANCELLED' });
  const result = await stable;
  await published;
  assert.deepEqual(result, { baseURL: current, token: 'fresh-token', stateDirectory: stateDir, instanceId, capabilities: {} });
  assert.equal(spawned, 1);
  assert.equal(unreferenced, 1);
  assert.equal(issued, 1);
  assert.deepEqual(calls.filter(([_, __, auth]) => auth), [[current, '/api/capabilities', 'Bearer fresh-token']]);
  assert.equal(await readFile(join(stateDir, 'desktop-service.log'), 'utf8'), '');
});

test('the auto credential is scoped to its state directory and health is rechecked after issuance', async (t) => {
  const stateDir = await state(t);
  await publish(stateDir);
  let tokenIssued = false;
  await assert.rejects(ensureLocalService(
    preferences({ baseURL: current, token: 'other-state', stateDirectory: join(stateDir, 'other') }),
    {
      stateDir,
      async fetch(url, { headers }) {
        assert.equal(url.pathname, '/healthz');
        assert.equal(headers?.Authorization, undefined);
        return health(tokenIssued ? differentInstance : instanceId);
      },
      spawn: () => assert.fail('verified service already running'),
      async execFile() {
        tokenIssued = true;
        return { stdout: '{"token":"fresh-local"}' };
      },
    },
  ), { message: 'LOCAL_SERVICE_AUTH_FAILED' });
  assert.equal(tokenIssued, true);
});

test('a different managed build is replaced only after the old instance confirms it is idle', async t => {
  const stateDir = await state(t);
  await publish(stateDir);
  const prefs = preferences({ token: 'saved', stateDirectory: stateDir });
  let busy = true, launches = 0;
  const options = {
    stateDir, serviceEnvironment: async () => ({}),
    async fetch(url, { method, headers }) {
      if (url.pathname === '/healthz') return health();
      if (url.pathname === '/api/capabilities')
        return Response.json(launches ? serviceVersion : { ...serviceVersion, buildId: 'old', desktopManaged: true });
      assert.equal(url.pathname, '/api/local/stop-if-idle');
      assert.equal(method, 'POST');
      assert.equal(headers['X-OMU-Instance'], instanceId);
      assert.equal(headers.Authorization, 'Bearer saved');
      if (busy) return new Response(null, { status: 409 });
      await rm(join(stateDir, 'connection.json'));
      return new Response(null, { status: 204 });
    },
    spawn(_node, _args, { env }) {
      launches++;
      assert.equal(env.OMU_DESKTOP_MANAGED, '1');
      void publish(stateDir);
      return Object.assign(new EventEmitter(), { unref() {} });
    },
  };
  assert.equal((await ensureLocalService(prefs, options)).token, 'saved');
  assert.equal(launches, 0);
  busy = false;
  await ensureLocalService(prefs, { ...options, allowUpgrade: false });
  assert.equal(launches, 0);
  assert.equal((await ensureLocalService(prefs, options)).token, 'saved');
  assert.equal(launches, 1);
  assert.equal(serviceVersionWarning({}), 'SERVICE_VERSION_UNKNOWN');
  assert.equal(serviceVersionWarning({ ...serviceVersion, protocolVersion: 2 }), 'SERVICE_PROTOCOL_MISMATCH');
  assert.equal(serviceVersionWarning(serviceVersion), undefined);
});

test('a daemon which never publishes a verified connection times out', async (t) => {
  const stateDir = await state(t);
  await assert.rejects(ensureLocalService(preferences(), {
    stateDir,
    timeoutMs: 25,
    serviceEnvironment: async () => ({}),
    fetch: () => assert.fail('no published connection'),
    spawn: () => Object.assign(new EventEmitter(), { unref() {} }),
    execFile: () => assert.fail('unverified service must never receive a token'),
  }), { message: 'LOCAL_SERVICE_START_TIMEOUT' });
});

test('settings restart a managed build once, reusing its token and refreshing model capabilities', async t => {
  const stateDir = await state(t);
  await publish(stateDir, outdated);
  const prefs = preferences({ baseURL: outdated, token: 'saved', stateDirectory: stateDir });
  const steps = [];
  const info = { ...serviceVersion, desktopManaged: true };
  const updated = { ...info, modelProfiles: [{ id: 'default', allowsImages: true }] };
  const options = {
    stateDir, instanceId, timeoutMs: 2000,
    async beforeRestart() { steps.push('save'); },
    async serviceEnvironment(_secure, { strict }) {
      assert.equal(strict, true);
      steps.push('validate');
      return { OMU_ALLOW_MODEL_IMAGES: 'true' };
    },
    async fetch(url, { method, headers, redirect }) {
      assert.equal(redirect, 'error');
      if (url.pathname === '/healthz') return health(url.origin === outdated ? instanceId : differentInstance);
      assert.equal(headers.Authorization, 'Bearer saved');
      if (url.pathname === '/api/capabilities') {
        steps.push(url.origin === outdated ? 'verify' : 'refresh');
        return Response.json(url.origin === outdated ? info : updated);
      }
      assert.equal(url.href, outdated + '/api/local/stop-if-idle');
      assert.equal(method, 'POST');
      assert.equal(headers['X-OMU-Instance'], instanceId);
      steps.push('stop');
      await rm(join(stateDir, 'connection.json'));
      return new Response(null, { status: 204 });
    },
    spawn(_node, _args, { env }) {
      steps.push('start');
      assert.equal(env.OMU_ALLOW_MODEL_IMAGES, 'true');
      assert.equal(env.OMU_DESKTOP_MANAGED, '1');
      void publish(stateDir, current, differentInstance);
      return Object.assign(new EventEmitter(), { unref() {} });
    },
    execFile: () => assert.fail('must never issue a fresh token to restart'),
  };
  const restarting = restartLocalService(prefs, options);
  const reconnecting = ensureLocalService(prefs, options);
  await assert.rejects(restartLocalService(prefs, options), { message: 'LOCAL_SERVICE_BUSY' });
  const [result, reconnected] = await Promise.all([restarting, reconnecting]);
  assert.deepEqual(steps, ['verify', 'save', 'validate', 'stop', 'start', 'refresh']);
  assert.equal(result, reconnected);
  assert.deepEqual(result, {
    baseURL: current, token: 'saved', stateDirectory: stateDir, instanceId: differentInstance, capabilities: updated,
  });
});

test('windowless reload reuses desktop authorization, verifies the new build and keeps encoder settings', async t => {
  const stateDir = await state(t);
  const prefs = {
    ...preferences({ baseURL: outdated, token: 'saved', stateDirectory: stateDir }),
    config: () => ({ mode: 'local' }),
  };
  let peer, busy, wrongBuild, launches = 0;
  const options = {
    stateDir, timeoutMs: 2000,
    serviceEnvironment: async (_secure, { strict }) => {
      assert.equal(strict, true);
      return { OMU_FFMPEG_PATH: join(stateDir, 'test-ffmpeg') };
    },
    async fetch(url, { headers }) {
      const original = url.origin === outdated;
      if (url.pathname === '/healthz') return health(original ? instanceId : differentInstance);
      assert.equal(headers.Authorization, 'Bearer saved');
      if (url.pathname === '/api/capabilities') return Response.json({
        ...serviceVersion, desktopManaged: true,
        buildId: original || wrongBuild ? 'other' : serviceVersion.buildId,
      });
      assert.equal(url.pathname, '/api/local/stop-if-idle');
      assert.equal(original, true);
      assert.equal(headers['X-OMU-Instance'], instanceId);
      if (busy) return new Response(null, { status: 409 });
      await rm(join(stateDir, 'connection.json'));
      if (peer) await publish(stateDir, current, differentInstance);
      return new Response(null, { status: 204 });
    },
    spawn(_node, _args, { env }) {
      launches++;
      assert.equal(env.OMU_FFMPEG_PATH, join(stateDir, 'test-ffmpeg'));
      void publish(stateDir, current, differentInstance);
      return Object.assign(new EventEmitter(), { unref() {} });
    },
    execFile: () => assert.fail('reload must not create a new credential'),
  };
  await publish(stateDir, outdated);
  busy = true;
  await assert.rejects(reloadLocalBuild(prefs, options), /LOCAL_SERVICE_BUSY/);
  assert.equal(launches, 0);
  busy = false;
  assert.deepEqual(await reloadLocalBuild(prefs, options), { status: 'ready', ...serviceVersion });
  assert.equal(launches, 1);
  peer = true;
  await publish(stateDir, outdated);
  assert.deepEqual(await reloadLocalBuild(prefs, options), { status: 'ready', ...serviceVersion });
  wrongBuild = true;
  await publish(stateDir, outdated);
  await assert.rejects(reloadLocalBuild(prefs, options), /SERVICE_BUILD_MISMATCH/);
  assert.equal(launches, 1);
  await assert.rejects(reloadLocalBuild({ config: () => ({ mode: 'custom' }) }, options), /LOCAL_SERVICE_NOT_MANAGED/);
  await assert.rejects(reloadLocalBuild({ config: () => ({ mode: 'local', storageWarning: 'KEYCHAIN_UNAVAILABLE' }) },
    options), /KEYCHAIN_UNAVAILABLE/);
});

test('settings cannot change a manual, newer, unverified or replaced service', async t => {
  const stateDir = await state(t);
  await publish(stateDir);
  const local = { baseURL: current, token: 'saved', stateDirectory: stateDir };
  let saved = 0, tokenSent = 0, advertised;
  const options = {
    stateDir, instanceId,
    beforeRestart() { saved++; },
    async fetch(url) {
      if (url.pathname === '/healthz') return health();
      tokenSent++;
      assert.equal(url.pathname, '/api/capabilities');
      return Response.json(advertised);
    },
  };
  for (const [prefs, target, message] of [
    [{ ...preferences(local), config: () => ({ mode: 'custom' }) }, instanceId, 'LOCAL_SERVICE_NOT_MANAGED'],
    [preferences({ ...local, stateDirectory: join(stateDir, 'other') }), instanceId, 'LOCAL_SERVICE_NOT_MANAGED'],
    [preferences({ ...local, baseURL: outdated }), instanceId, 'LOCAL_SERVICE_INSTANCE_CHANGED'],
    [preferences(local), differentInstance, 'LOCAL_SERVICE_INSTANCE_CHANGED'],
    [preferences({ ...local, token: '' }), instanceId, 'LOCAL_SERVICE_AUTH_FAILED'],
  ]) {
    await assert.rejects(restartLocalService(prefs, { ...options, instanceId: target }), { message });
  }
  assert.equal(tokenSent, 0);
  for (const info of [
    {}, { desktopManaged: false }, { desktopManaged: true, version: '999.0.0' },
    { desktopManaged: true, protocolVersion: serviceVersion.protocolVersion + 1 },
  ]) {
    advertised = info;
    await assert.rejects(restartLocalService(preferences(local), options), { message: 'LOCAL_SERVICE_NOT_MANAGED' });
  }
  assert.equal(saved, 0);
});

test('settings failures, a busy service or unsupported stop never force a restart', async t => {
  const stateDir = await state(t);
  await publish(stateDir);
  const prefs = preferences({ baseURL: current, token: 'saved', stateDirectory: stateDir });
  let attempts = 0, launches = 0, status, instance = instanceId;
  const options = {
    stateDir, instanceId, serviceEnvironment: async () => ({}),
    spawn() { launches++; },
    async fetch(url) {
      if (url.pathname === '/healthz') return health(instance);
      if (url.pathname === '/api/capabilities') return Response.json({ ...serviceVersion, desktopManaged: true });
      attempts++;
      return new Response(null, { status });
    },
  };
  await assert.rejects(restartLocalService(prefs, {
    ...options, beforeRestart: async () => { throw Error('SETTINGS_WRITE_FAILED'); },
  }), { message: 'SETTINGS_WRITE_FAILED' });
  await assert.rejects(restartLocalService(prefs, {
    ...options, serviceEnvironment: async () => { throw Error('KEYCHAIN_UNAVAILABLE'); },
  }), { message: 'KEYCHAIN_UNAVAILABLE' });
  assert.equal(attempts, 0);
  status = 409;
  await assert.rejects(restartLocalService(prefs, options), { message: 'LOCAL_SERVICE_BUSY' });
  status = 404;
  await assert.rejects(restartLocalService(prefs, options), { message: 'LOCAL_SERVICE_NOT_MANAGED' });
  await assert.rejects(restartLocalService(prefs, {
    ...options, async serviceEnvironment() {
      instance = differentInstance;
      await publish(stateDir, current, instance);
      return {};
    },
  }), { message: 'LOCAL_SERVICE_INSTANCE_CHANGED' });
  assert.equal(attempts, 2);
  assert.equal(launches, 0);
});

test('monitor keeps a busy unversioned service usable and reconnects once when idle', async t => {
  const stateDir = await state(t);
  await publish(stateDir, outdated);
  const local = { baseURL: outdated, token: 'saved', stateDirectory: stateDir };
  const phases = [];
  let launches = 0, stops = 0, busy = true, missProbe = true;
  const bench = new Workbench(event => phases.push(event), {
    preferences: {
      ...preferences(local), config: () => ({ mode: 'local' }),
      configureLocal({ baseURL, token }) { assert.equal(token, local.token); local.baseURL = baseURL; },
    },
    localServiceOptions: {
      stateDir, serviceEnvironment: async () => ({}),
      execFile: () => assert.fail('retries must reuse the encrypted token'),
      async fetch(url, { headers }) {
        if (url.pathname === '/healthz' && missProbe) {
          missProbe = false;
          throw Error('slow first health probe');
        }
        if (url.pathname === '/healthz') return health(url.origin === outdated ? instanceId : differentInstance);
        if (url.pathname === '/api/capabilities') return Response.json({
          desktopManaged: true, drivers: [], ...(launches && serviceVersion),
        });
        assert.equal(url.pathname, '/api/local/stop-if-idle');
        assert.equal(headers['X-OMU-Instance'], instanceId);
        stops++;
        if (busy) return new Response(null, { status: 409 });
        await rm(join(stateDir, 'connection.json'));
        return new Response(null, { status: 204 });
      },
      spawn() {
        launches++;
        void publish(stateDir, current, differentInstance);
        return Object.assign(new EventEmitter(), { unref() {} });
      },
    },
    createClient: ({ baseURL }) => ({ baseURL, async json(path) {
      assert.equal(path, '/readyz');
      return { status: 'ok' };
    } }),
  });
  t.after(() => bench.shutdown());
  await bench.checkLocal();
  assert.equal(bench.config().serviceWarning, 'SERVICE_UPGRADE_PENDING');
  assert.equal(bench.context().api.baseURL, outdated);
  const original = bench.context().api;
  phases.length = 0;
  missProbe = true;
  await Promise.all([bench.checkLocal(), bench.checkLocal()]);
  assert.equal(stops, 2);
  assert.equal(launches, 0);
  assert.equal(bench.context().api, original);
  assert.deepEqual(phases, []);
  busy = false;
  await Promise.all([bench.checkLocal(), bench.checkLocal()]);
  await bench.checkLocal();
  assert.equal(stops, 3);
  assert.equal(launches, 1);
  assert.equal(local.baseURL, current);
  assert.equal(bench.context().api.baseURL, current);
  assert.equal(bench.config().serviceWarning, undefined);
  assert.deepEqual(phases.map(e => e.config.connectionStatus), ['connecting', 'online']);
  assert.equal(phases.at(-1).reconnected, true);
});

test('upgrade retries cannot stop a replacement instance, even on the same port', async t => {
  const stateDir = await state(t);
  await publish(stateDir);
  const prefs = preferences({ token: 'saved', stateDirectory: stateDir });
  let instance = instanceId, stops = 0;
  const options = {
    stateDir,
    async fetch(url) {
      if (url.pathname === '/healthz') return health(instance);
      if (url.pathname === '/api/capabilities')
        return Response.json({ ...serviceVersion, buildId: 'different', desktopManaged: true });
      stops++;
      return new Response(null, { status: 409 });
    },
  };
  const { pendingUpgrade } = await ensureLocalService(prefs, options);
  assert.equal(pendingUpgrade.instanceId, instanceId);
  instance = differentInstance;
  await publish(stateDir, current, instance);
  const result = await ensureLocalService(prefs, { ...options, upgradeTarget: pendingUpgrade });
  assert.equal(result.pendingUpgrade, undefined);
  assert.equal(stops, 1);
});

test('manual, newer, current and forbidden services are never forcibly replaced', async t => {
  const stateDir = await state(t);
  await publish(stateDir);
  const prefs = preferences({ token: 'saved', stateDirectory: stateDir });
  for (const [info, expected] of [
    [{ desktopManaged: false }, 0],
    [{ ...serviceVersion, desktopManaged: true }, 0],
    [{ ...serviceVersion, desktopManaged: true, protocolVersion: serviceVersion.protocolVersion + 1 }, 0],
    [{ desktopManaged: true, version: '999.0.0' }, 0],
    [{ ...serviceVersion, desktopManaged: true, buildId: 'old' }, 1],
  ]) {
    let stops = 0;
    const config = await ensureLocalService(prefs, {
      stateDir,
      async fetch(url) {
        if (url.pathname === '/healthz') return health();
        if (url.pathname === '/api/capabilities') return Response.json(info);
        stops++;
        return new Response(null, { status: 403 });
      },
      spawn: () => assert.fail('no replacement'),
    });
    assert.equal(config.baseURL, current);
    assert.equal(config.pendingUpgrade, undefined);
    assert.equal(stops, expected);
  }
});
