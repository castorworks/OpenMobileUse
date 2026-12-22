import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ApiData, ApiError } from '../storage/api-data.js';
import { apiStateDirectory } from '../service/local-connection.js';
import type { RunServiceOptions } from '../service/runs/service.js';
import { imageLocator } from '../service/runs/submission.js';
import { createApiServer, defaultPort } from '../api/server.js';
import { modelConfig, type ModelProfile } from '../ai/models/chat.js';
import { detectLocalOllama } from '../ai/models/local.js';
import { installedUiVenus } from '../ai/models/ui-venus.js';

const sharedStateDir = () => resolve(process.env.OMU_STATE_DIR ?? join(homedir(), '.openmobileuse'));
const apiStateDir = (directory?: string) =>
  directory === undefined ? apiStateDirectory() : resolve(directory);

function profilesFromEnvironment() {
  const raw = process.env.OMU_MODEL_PROFILES;
  const profiles: NonNullable<RunServiceOptions['profiles']> = [];
  const privateVariables = new Set(['OMU_API_TOKEN', 'DEEPSEEK_API_KEY', 'OMU_MODEL_PROFILES']);
  const configuredKey = process.env.OMU_MODEL_KEY_ENV;
  if (configuredKey) privateVariables.add(configuredKey);
  try {
    if (raw !== undefined) {
      type Entry = Parameters<typeof modelConfig>[0] & Omit<ModelProfile, 'config' | 'localLocator'>;
      let entries: unknown;
      try { entries = JSON.parse(raw); }
      catch { throw new ApiError(400, 'INVALID_MODEL_PROFILES'); }
      if (!Array.isArray(entries)) throw new ApiError(400, 'INVALID_MODEL_PROFILES');
      for (const entry of entries as (Entry | null)[]) {
        if (typeof entry?.apiKeyEnv === 'string') privateVariables.add(entry.apiKeyEnv);
      }
      for (const entry of entries as (Entry | null)[]) {
        if (typeof entry?.id !== 'string' || !/^[\w.-]+$/.test(entry.id) ||
            profiles.some((candidate) => candidate.id === entry.id))
          throw new ApiError(400, 'INVALID_MODEL_PROFILE');
        const config = modelConfig(entry);
        if (config.keyEnv) privateVariables.add(config.keyEnv);
        profiles.push({
          id: entry.id, allowsImages: entry.allowsImages === true, config,
          locatorProfile: entry.locatorProfile, locatorFormat: entry.locatorFormat,
        });
      }
      for (const profile of profiles) {
        if (profile.locatorProfile !== undefined) imageLocator(profiles, profile);
      }
      return profiles;
    }
    if (process.env.OMU_MODEL_BASE_URL || process.env.OMU_MODEL || process.env.DEEPSEEK_API_KEY || configuredKey) {
      const tokens = process.env.OMU_MODEL_CONTEXT_TOKENS;
      const config = modelConfig({
        baseURL: process.env.OMU_MODEL_BASE_URL, model: process.env.OMU_MODEL, apiKeyEnv: configuredKey,
        contextTokens: tokens === undefined ? undefined : Number(tokens),
      });
      if (config.keyEnv) privateVariables.add(config.keyEnv);
      return [{ id: 'default', allowsImages: process.env.OMU_ALLOW_MODEL_IMAGES === 'true', config }];
    }
  } finally {
    for (const name of privateVariables) delete process.env[name];
  }
}

function limitsFromEnvironment(): RunServiceOptions['limits'] {
  const raw = process.env.OMU_API_LIMITS;
  if (!raw) return;
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ApiError(400, 'INVALID_API_LIMITS'); }
  const keys = new Set([
    'requestBytes', 'queuePerDevice', 'observationTtlMs', 'maximumTimeoutMs', 'defaultTimeoutMs',
    'runRetentionMs', 'eventRetentionMs', 'screenshotRetentionMs', 'runHistoryLimit',
  ]);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([key, item]) => !keys.has(key) || !Number.isSafeInteger(item) ||
        item < (key === 'queuePerDevice' ? 0 : 1))) throw new ApiError(400, 'INVALID_API_LIMITS');
  const result = value as NonNullable<RunServiceOptions['limits']>;
  if ((result.defaultTimeoutMs ?? 300_000) > (result.maximumTimeoutMs ?? 900_000))
    throw new ApiError(400, 'INVALID_API_LIMITS');
  return result;
}

export async function serveFromArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      host: { type: 'string' }, port: { type: 'string' }, 'state-dir': { type: 'string' },
      'tls-cert': { type: 'string' }, 'tls-key': { type: 'string' },
      'appium-mode': { type: 'string' }, 'appium-url': { type: 'string' },
    },
  });
  const port = Number(values.port ?? process.env.OMU_API_PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ApiError(400, 'INVALID_PORT');
  if (Boolean(values['tls-key']) !== Boolean(values['tls-cert'])) throw new ApiError(400, 'INCOMPLETE_TLS_CONFIGURATION');
  const appiumMode = values['appium-mode'] ?? process.env.OMU_APPIUM_MODE ?? 'managed';
  if (appiumMode !== 'external' && appiumMode !== 'managed') throw new ApiError(400, 'INVALID_APPIUM_MODE');
  const bootstrapToken = process.env.OMU_API_TOKEN;
  const explicitProfiles = process.env.OMU_MODEL_PROFILES !== undefined;
  let profiles = profilesFromEnvironment();
  if (profiles === undefined) {
    const local = await detectLocalOllama(process.env.OMU_ALLOW_MODEL_IMAGES === 'true');
    profiles = local ? [local] : [];
  }
  // Explicit profile lists own their screenshot routing. The standard
  // desktop/CLI model can use an installed local grounder without changing
  // the planner, its saved credentials, or the image permission.
  const planner = profiles[0];
  const venus = planner?.allowsImages && !explicitProfiles
    ? await installedUiVenus() : undefined;
  if (venus) planner.localLocator = venus.locator;
  const service = await createApiServer({
    directory: apiStateDir(values['state-dir']), lockDirectory: sharedStateDir(),
    host: values.host ?? process.env.OMU_API_HOST, port, bootstrapToken, profiles,
    announceLocalConnection: true, desktopManaged: process.env.OMU_DESKTOP_MANAGED === '1',
    driverOptions: { appiumMode, appiumUrl: values['appium-url'] ?? process.env.OMU_APPIUM_URL },
    limits: limitsFromEnvironment(),
    logger: process.env.OMU_API_LOG_REQUESTS === 'true' ? (entry) => console.error(JSON.stringify(entry)) : undefined,
    tls: values['tls-cert'] && values['tls-key'] ?
      { cert: readFileSync(values['tls-cert']), key: readFileSync(values['tls-key']) } : undefined,
    origins: (process.env.OMU_API_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean),
  });
  const stop = () => { void service.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (venus) process.once('exit', venus.stop);
  try {
    console.log(JSON.stringify({ url: service.url }));
    await once(service.server, 'close');
    await service.close();
  } finally {
    if (venus) {
      process.off('exit', venus.stop);
      venus.stop();
    }
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export async function authFromArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      subject: { type: 'string' }, permissions: { type: 'string' }, devices: { type: 'string' },
      'state-dir': { type: 'string' },
    },
    allowPositionals: true,
  });
  if (positionals[0] !== 'token' || !['create', 'revoke'].includes(positionals[1]))
    throw new ApiError(400, 'INVALID_AUTH_COMMAND', 'omu auth token create --subject <id> | omu auth token revoke <tokenId>');
  const data = new ApiData(apiStateDir(values['state-dir']));
  try {
    if (positionals[1] === 'create') {
      if (!values.subject || positionals.length !== 2) throw new ApiError(400, 'INVALID_SUBJECT');
      const list = (value?: string) => [...new Set((value ?? '*').split(',').map((part) => part.trim()))];
      console.log(JSON.stringify(data.issueToken(values.subject, list(values.permissions), list(values.devices))));
    } else {
      if (positionals.length !== 3) throw new ApiError(400, 'INVALID_TOKEN_ID');
      data.revokeToken(positionals[2]);
      console.log(JSON.stringify({ id: positionals[2], revoked: true }));
    }
  } finally {
    data.close();
  }
}
