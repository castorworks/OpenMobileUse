import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { discoverLocalConnection, localConnectionFile, localInstanceHeader } from '../../../dist/service/local-connection.js';
import { serviceVersion, serviceVersionWarning } from '../../../dist/service/version.js';

function sameInstance(a, b) {
  return a?.instanceId === b.instanceId && a.url === b.url;
}

function newerService(info) {
  if (info.protocolVersion > serviceVersion.protocolVersion) return true;
  // Compare the numeric release part only. A build hash has no ordering.
  const release = typeof info.version === 'string' && /^\d+\.\d+\.\d+/.exec(info.version)?.[0];
  return release && release.localeCompare(serviceVersion.version.split('-')[0], 'en', { numeric: true }) > 0;
}

export function canRestartService(info) {
  return info?.desktopManaged === true && !newerService(info);
}

async function stopLegacy({ directory, connection, node, entry, signal, fetch, upgradeTarget }) {
  const { isLegacyBusy, stopLegacyIfIdle } = await import('./legacy-idle.mjs');
  // A cheap read can defer another process inspection. Only the locked check
  // below can authorize shutdown.
  if (upgradeTarget && isLegacyBusy(directory)) return 'busy';
  const { identifyLegacyDaemon } = await import('./legacy-process.mjs');
  const daemon = await identifyLegacyDaemon({ directory, connection, node, entry, signal });
  if (!daemon) return 'unverified';
  try {
    if (!sameInstance(await discoverLocalConnection(directory, { fetch, signal }), connection))
      throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
    // On Windows a terminated legacy process leaves connection.json behind.
    // The adapter waits for exit. Let normal verified discovery replace that file.
    return await stopLegacyIfIdle({ directory, signal, stop: daemon.stop });
  } finally {
    daemon.dispose?.();
  }
}

async function waitForShutdown({ directory, connection, fetch, signal, timeoutMs = 25_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (await lstat(join(directory, localConnectionFile)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) {
    if (Date.now() >= deadline) throw Error('LOCAL_SERVICE_START_TIMEOUT');
    await sleep(100, undefined, { signal });
    const current = await discoverLocalConnection(directory, { fetch, signal });
    if (current && !sameInstance(current, connection)) break;
  }
}

export async function stopForUpgrade(info, options) {
  const { connection, directory, upgradeTarget } = options;
  // Only the instance found at startup is eligible, even if a different
  // workbench replaces it on the same port while this one waits.
  if (upgradeTarget && (upgradeTarget.directory !== directory || !sameInstance(upgradeTarget, connection)))
    return 'skipped';
  if (!serviceVersionWarning(info) || newerService(info)) return 'skipped';
  if (!Object.hasOwn(info, 'desktopManaged')) return stopLegacy(options);
  if (info.desktopManaged !== true) return 'skipped';
  const outcome = await stopManagedService(options);
  return outcome === 'unsupported' ? stopLegacy(options) : outcome;
}

// An explicit settings restart never falls back to legacy process inspection.
export async function stopManagedService(options) {
  const { connection, token, directory, fetch, signal } = options;
  if (!sameInstance(await discoverLocalConnection(directory, { fetch, signal }), connection))
    throw Error('LOCAL_SERVICE_INSTANCE_CHANGED');
  let response;
  try {
    response = await fetch(new URL('/api/local/stop-if-idle', connection.url), {
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, [localInstanceHeader]: connection.instanceId },
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    signal.throwIfAborted();
    // A lost response can also mean shutdown has already begun.
    return 'busy';
  }
  if (response.status === 409 || response.status >= 500) return 'busy';
  if (response.status === 404 || response.status === 405) return 'unsupported';
  if (response.status !== 204) return 'skipped';
  await waitForShutdown(options);
  return 'stopped';
}
