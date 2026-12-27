import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, open } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { projectRoot as project } from '../../../dist/paths.js';
import { promisify } from 'node:util';
import { apiStateDirectory, discoverLocalConnection } from '../../../dist/service/local-connection.js';
import { serviceVersionWarning } from '../../../dist/service/version.js';
import { canRestartService, stopForUpgrade, stopManagedService } from './upgrade.mjs';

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

async function daemonEnvironment(preferences, options, signal, strict = false) {
  const serviceEnvironment = options.serviceEnvironment ??
    (await import('./environment.mjs')).serviceEnvironment;
  signal.throwIfAborted();
  const env = nodeEnvironment(await serviceEnvironment(options.secure ?? preferences.secure, { strict }));
  const bin = join(project, 'bin');
  const shim = await lstat(join(bin, 'node')).catch(() => null);
  if (shim?.isFile()) {
    const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
    env[key] = [bin, env[key]].filter(Boolean).join(delimiter);
    env.OMU_NODE_BINARY = options.node ?? process.execPath;
  }
  return env;
}

async function startLocalDaemon(directory, preferences, options, fetch, signal, preparedEnvironment) {
  const environment = preparedEnvironment ?? await daemonEnvironment(preferences, options, signal);
  environment.OMU_DESKTOP_MANAGED = '1';
  const existing = await discoverLocalConnection(directory, { fetch, signal });
  // Never report another client's replacement as a successful settings change.
  if (existing && preparedEnvironment) throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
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
  const config = {
    baseURL: connection.url, token, stateDirectory: directory, instanceId: connection.instanceId, capabilities: info,
  };
  if (options.allowUpgrade === false) return config;
  const outcome = await stopForUpgrade(info, {
    connection, token, directory, fetch, signal, timeoutMs: options.timeoutMs,
    node: options.node ?? process.execPath, entry: options.entry ?? defaultEntry,
    upgradeTarget: options.upgradeTarget,
  });
  if (outcome === 'busy')
    return { ...config, pendingUpgrade: { ...connection, directory } };
  if (outcome !== 'stopped') return config;
  options.onRestart?.();
  const next = await startLocalDaemon(directory, preferences, options, fetch, signal);
  const updated = await capabilities(next, token, fetch, signal);
  if (!updated) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  return { ...config, baseURL: next.url, instanceId: next.instanceId, capabilities: updated };
}

async function restart(directory, preferences, options, signal) {
  const fetch = options.fetch ?? globalThis.fetch;
  const { baseURL, stateDirectory, token } = preferences.clientConfig();
  if (preferences.config?.().mode === 'custom' || stateDirectory !== directory)
    throw Error('LOCAL_SERVICE_NOT_MANAGED');
  const connection = await discoverLocalConnection(directory, { fetch, signal });
  if (!connection || connection.url !== baseURL ||
      (options.instanceId !== undefined && options.instanceId !== connection.instanceId))
    throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
  const info = await capabilities(connection, token, fetch, signal);
  if (!info) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  if (!canRestartService(info)) throw Error('LOCAL_SERVICE_NOT_MANAGED');

  // Save and validate the launch environment before asking the old instance to exit.
  signal.throwIfAborted();
  await options.beforeRestart?.();
  const environment = await daemonEnvironment(preferences, options, signal, true);
  const outcome = await stopManagedService({
    connection, token, directory, fetch, signal, timeoutMs: options.timeoutMs,
  });
  if (outcome === 'busy') throw Error('LOCAL_SERVICE_BUSY');
  if (outcome !== 'stopped') throw Error('LOCAL_SERVICE_NOT_MANAGED');
  options.onRestart?.();
  const next = await startLocalDaemon(directory, preferences, options, fetch, signal, environment);
  if (next.instanceId === connection.instanceId) throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
  const updated = await capabilities(next, token, fetch, signal);
  if (!updated) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  if (!canRestartService(updated)) throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
  return { baseURL: next.url, token, stateDirectory: directory, instanceId: next.instanceId, capabilities: updated };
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

async function connect(preferences, options, operation) {
  options.signal?.throwIfAborted();
  const directory = options.stateDir === undefined ? apiStateDirectory() : resolve(options.stateDir);
  let entry = connecting.get(directory);
  // Reconnects may join an in-flight restart, but a new settings write cannot
  // silently join a connection attempt that would skip its beforeRestart hook.
  if (operation === restart && entry && !entry.controller.signal.aborted) throw Error('LOCAL_SERVICE_BUSY');
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    entry = { controller, users: 0 };
    const owned = entry;
    entry.promise = operation(directory, preferences, options, controller.signal).finally(() => {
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

export function ensureLocalService(preferences, options = {}) {
  return connect(preferences, options, bootstrap);
}

export function restartLocalService(preferences, options = {}) {
  return connect(preferences, options, restart);
}

// A service-only build reload never issues credentials or writes preferences.
// The running workbench's connection monitor discovers the new port itself.
export async function reloadLocalBuild(preferences, options = {}) {
  const saved = preferences.config();
  if (saved.mode !== 'local') throw Error('LOCAL_SERVICE_NOT_MANAGED');
  if (saved.configError || saved.storageWarning) throw Error(saved.configError ?? saved.storageWarning);
  const directory = options.stateDir === undefined ? apiStateDirectory() : resolve(options.stateDir);
  const fetch = options.fetch ?? globalThis.fetch;
  const signal = options.signal ?? AbortSignal.timeout(55000);
  const previous = await discoverLocalConnection(directory, { fetch, signal });
  if (!previous) throw Error('LOCAL_SERVICE_NOT_MANAGED');
  let stopped = false, info;
  try {
    const result = await restartLocalService(preferences, {
      ...options, signal, instanceId: previous.instanceId, onRestart: () => { stopped = true; },
    });
    info = result.capabilities;
  } catch (error) {
    // A workbench monitoring the same directory can win the launch race.
    // Only accept its replacement after the original confirmed an idle stop.
    if (!stopped || !['LOCAL_SERVICE_INSTANCE_CHANGED', 'LOCAL_SERVICE_START_FAILED'].includes(error.message))
      throw error;
    const deadline = Date.now() + (options.timeoutMs ?? 25_000);
    let next;
    do {
      next = await discoverLocalConnection(directory, { fetch, signal });
      if (next || Date.now() >= deadline) break;
      await sleep(150, undefined, { signal });
    } while (!signal.aborted);
    if (!next || next.instanceId === previous.instanceId) throw error;
    info = await capabilities(next, preferences.clientConfig().token, fetch, signal);
    if (!info) throw Error('LOCAL_SERVICE_AUTH_FAILED');
  }
  if (!canRestartService(info)) throw Error('LOCAL_SERVICE_NOT_MANAGED');
  const warning = serviceVersionWarning(info);
  if (warning) throw Error(warning);
  return { status: 'ready', version: info.version, buildId: info.buildId, protocolVersion: info.protocolVersion };
}
