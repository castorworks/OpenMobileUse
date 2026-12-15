import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, open } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot as project } from '../../../dist/paths.js';
import { promisify } from 'node:util';
import { apiStateDirectory, discoverLocalConnection } from '../../../dist/service/local-connection.js';
import { stopForUpgrade } from './upgrade.mjs';

const defaultEntry = join(project, 'dist', 'cli.js');
const exec = promisify(execFile);
const connecting = new Map();
function removeEnvironmentValues(env, names) {
  const normalize = (key) => process.platform === 'win32' ? key.toUpperCase() : key;
  const removed = new Set([...names].filter((key) => typeof key === 'string').map(normalize));
  for (const key of Object.keys(env)) if (removed.has(normalize(key))) delete env[key];
}

function nodeEnvironment(environment) {
  const env = { ...environment };
  removeEnvironmentValues(env, ['OMU_API_TOKEN', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']);
  env.ELECTRON_RUN_AS_NODE = '1';
  if (env.OMU_STATE_DIR !== undefined) env.OMU_STATE_DIR = resolve(env.OMU_STATE_DIR);
  return env;
}

function authEnvironment() {
  const env = nodeEnvironment(process.env);
  const secretKeys = new Set(['DEEPSEEK_API_KEY', 'OMU_MODEL_PROFILES', process.env.OMU_MODEL_KEY_ENV]);
  try {
    const profiles = JSON.parse(process.env.OMU_MODEL_PROFILES ?? '[]');
    if (Array.isArray(profiles)) for (const profile of profiles) secretKeys.add(profile?.apiKeyEnv);
  } catch { /* Omit the raw model configuration below. */ }
  removeEnvironmentValues(env, secretKeys);
  return env;
}

async function daemonEnvironment(preferences, options, signal) {
  const serviceEnvironment = options.serviceEnvironment ??
    (await import('./environment.mjs')).serviceEnvironment;
  signal.throwIfAborted();
  const env = nodeEnvironment(await serviceEnvironment(options.secure ?? preferences.secure));
  const bin = join(project, 'bin');
  const shim = await lstat(join(bin, 'node')).catch(() => null);
  if (shim?.isFile()) {
    const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
    env[key] = [bin, env[key]].filter(Boolean).join(delimiter);
    env.OMU_NODE_BINARY = options.node ?? process.execPath;
  }
  return env;
}

async function startLocalDaemon(directory, preferences, options, fetch, signal) {
  const environment = await daemonEnvironment(preferences, options, signal);
  environment.OMU_DESKTOP_MANAGED = '1';
  const existing = await discoverLocalConnection(directory, { fetch, signal });
  if (existing) return existing;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const log = await open(join(directory, 'desktop-service.log'), 'a', 0o600);
  let failed = false;
  try {
    signal.throwIfAborted();
    const child = (options.spawn ?? spawn)(options.node ?? process.execPath, [
      options.entry ?? defaultEntry, 'serve', '--host', '127.0.0.1', '--port', '0', '--state-dir', directory,
    ], {
      cwd: project,
      env: environment,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    child.once('error', () => { failed = true; });
    child.once('exit', () => { failed = true; });
    child.unref();
  } catch {
    signal.throwIfAborted();
    throw Error('LOCAL_SERVICE_START_FAILED');
  } finally {
    await log.close();
  }
  const clock = Date.now() + (options.timeoutMs ?? 25_000);
  for (;;) {
    const connection = await discoverLocalConnection(directory, { fetch, signal });
    if (connection) return connection;
    const remaining = clock - Date.now();
    if (remaining <= 0) throw Error(failed ? 'LOCAL_SERVICE_START_FAILED' : 'LOCAL_SERVICE_START_TIMEOUT');
    await sleep(Math.min(150, remaining), undefined, { signal });
  }
}

async function capabilities(connection, token, fetch, signal) {
  if (typeof token !== 'string' || !token || /[^!-~]/.test(token)) return false;
  let response;
  try {
    response = await fetch(new URL('/api/capabilities', connection.url), {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    });
    if (response.ok) {
      const info = await response.json();
      if (info && typeof info === 'object' && !Array.isArray(info)) return info;
    }
    await response.body?.cancel().catch(() => {});
  } catch {
    signal.throwIfAborted();
    throw Error('API_UNREACHABLE');
  }
  // Only replace a rejected credential. A temporary outage must not mint
  // extra desktop tokens on every background retry.
  if (response.status === 401 || response.status === 403) return false;
  throw Error('API_INVALID_RESPONSE');
}

async function connectBuild(connection, token, directory, preferences, options, fetch, signal) {
  const info = await capabilities(connection, token, fetch, signal);
  if (!info) return;
  const config = { baseURL: connection.url, token, stateDirectory: directory };
  if (options.allowUpgrade === false) return config;
  const outcome = await stopForUpgrade(info, {
    connection, token, directory, fetch, signal, timeoutMs: options.timeoutMs,
    node: options.node ?? process.execPath, entry: options.entry ?? defaultEntry,
    upgradeTarget: options.upgradeTarget,
  });
  if (outcome === 'busy')
    return { ...config, capabilities: info, pendingUpgrade: { ...connection, directory } };
  if (outcome !== 'stopped') return options.upgradeTarget ? { ...config, capabilities: info } : config;
  options.onRestart?.();
  const next = await startLocalDaemon(directory, preferences, options, fetch, signal);
  const updated = await capabilities(next, token, fetch, signal);
  if (!updated) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  return { ...config, baseURL: next.url, capabilities: updated };
}

async function bootstrap(directory, preferences, options, signal) {
  const fetch = options.fetch ?? globalThis.fetch;
  // startLocalDaemon can rediscover a busy instance after a slow first probe.
  const connection = await discoverLocalConnection(directory, { fetch, signal }) ??
    await startLocalDaemon(directory, preferences, options, fetch, signal);
  const previous = preferences.clientConfig();
  if (previous.stateDirectory === directory) {
    const config = await connectBuild(connection, previous.token, directory, preferences, options, fetch, signal);
    if (config) return config;
  }
  signal.throwIfAborted();
  let issued;
  try {
    const { stdout } = await (options.execFile ?? exec)(options.node ?? process.execPath, [
      options.entry ?? defaultEntry, 'auth', 'token', 'create', '--subject', 'desktop-local', '--state-dir', directory,
    ], {
      cwd: project,
      env: authEnvironment(),
      signal,
      timeout: 12_000,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 65_536,
    });
    issued = JSON.parse(stdout);
  } catch {
    signal.throwIfAborted();
    throw Error('LOCAL_SERVICE_AUTH_FAILED');
  }
  // A replacement listening on the old port must pass the local instance check
  // before any generated token is sent.
  const current = await discoverLocalConnection(directory, { fetch, signal });
  if (!current) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  if (current.instanceId !== connection.instanceId || current.url !== connection.url)
    options = { ...options, allowUpgrade: false };
  const config = await connectBuild(current, issued?.token, directory, preferences, options, fetch, signal);
  if (!config) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  return config;
}

async function waitForConnection(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let cancel;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function ensureLocalService(preferences, options = {}) {
  options.signal?.throwIfAborted();
  const directory = options.stateDir === undefined ? apiStateDirectory() : resolve(options.stateDir);
  let entry = connecting.get(directory);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    entry = { controller, users: 0 };
    const owned = entry;
    entry.promise = bootstrap(directory, preferences, options, controller.signal).finally(() => {
      if (connecting.get(directory) === owned) connecting.delete(directory);
    });
    connecting.set(directory, entry);
  }
  entry.users++;
  try {
    return await waitForConnection(entry.promise, options.signal);
  } finally {
    if (--entry.users === 0) entry.controller.abort(Error('CANCELLED'));
  }
}
