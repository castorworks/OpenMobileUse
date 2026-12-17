import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { modelConfig } from '../../../dist/ai/models/chat.js';
import { stateRoot, writeJSON } from '../preferences/storage.mjs';
import { configureHost } from '../setup/host.mjs';

const savedKeyName = 'OMU_DESKTOP_MODEL_KEY';
const filename = 'desktop-settings.json';
const explicitModel = ['OMU_MODEL_BASE_URL', 'OMU_MODEL', 'OMU_MODEL_KEY_ENV', 'DEEPSEEK_API_KEY'];

async function savedHostSettings(directory, strict = true) {
  try {
    const raw = JSON.parse(await readFile(join(directory, filename), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    throw Error('INVALID_SETTINGS');
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw Error('INVALID_SETTINGS');
    return {};
  }
}

function validateModel(options, environment) {
  try {
    return modelConfig(options, environment);
  } catch (error) {
    if (error.message.startsWith('Missing model credential')) throw Error('MODEL_KEY_REQUIRED');
    throw Error('INVALID_MODEL_SETTINGS');
  }
}

// Check the endpoint and context size without opening the keychain. The
// provider's default keyEnv tells us whether a missing credential is allowed.
function inspectModel(baseURL, model, contextTokens) {
  if (typeof baseURL !== 'string' || typeof model !== 'string') throw Error('INVALID_MODEL_SETTINGS');
  return validateModel({ baseURL, model, contextTokens }, { DEEPSEEK_API_KEY: 'validation' });
}

function serviceSettings(saved, env) {
  const profilesFromEnv = env.OMU_MODEL_PROFILES !== undefined;
  const modelFromEnv = profilesFromEnv || explicitModel.some((name) => env[name]);
  const imagesFromEnv = profilesFromEnv || env.OMU_ALLOW_MODEL_IMAGES !== undefined;
  const contextFromEnv = modelFromEnv || env.OMU_MODEL_CONTEXT_TOKENS !== undefined;
  const settings = {
    endpoint: '', model: '', contextTokens: undefined, hasKey: false, allowImages: false,
    modelFromEnv, imagesFromEnv, contextFromEnv, profilesFromEnv,
  };
  // Profiles may contain private configuration. The workbench already gets
  // their IDs and image permissions from the authenticated capabilities API.
  if (profilesFromEnv) return settings;
  const tokens = env.OMU_MODEL_CONTEXT_TOKENS;
  const contextTokens = tokens === undefined ? undefined : Number(tokens);
  if (modelFromEnv) {
    const config = validateModel({
      baseURL: env.OMU_MODEL_BASE_URL, model: env.OMU_MODEL, apiKeyEnv: env.OMU_MODEL_KEY_ENV, contextTokens,
    }, env);
    settings.endpoint = config.baseURL;
    settings.model = config.model;
    settings.hasKey = !!config.key;
    settings.contextTokens = contextTokens;
    // A different host override must not inherit a saved provider's permission.
    settings.allowImages = saved.environmentImages?.endpoint === settings.endpoint &&
      saved.environmentImages.model === settings.model;
  } else {
    settings.contextTokens = contextTokens;
    if (saved.endpoint || saved.model || saved.keyRequired || saved.cipher) {
      const config = inspectModel(saved.endpoint, saved.model, contextTokens ?? saved.contextTokens);
      settings.endpoint = config.baseURL;
      settings.model = config.model;
      settings.hasKey = typeof saved.cipher === 'string' && !!saved.cipher;
      settings.contextTokens = config.contextTokens;
    }
    settings.allowImages = saved.allowImages === true;
  }
  if (imagesFromEnv) settings.allowImages = env.OMU_ALLOW_MODEL_IMAGES === 'true';
  return settings;
}

export async function readServiceSettings({ directory = stateRoot(), environment = process.env } = {}) {
  return serviceSettings(await savedHostSettings(directory), environment);
}

async function encryptKey(secure, key) {
  try {
    if (await secure.isAsyncEncryptionAvailable?.() === false ||
        (process.platform === 'linux' && secure.getSelectedStorageBackend?.() === 'basic_text'))
      throw Error();
    const encrypted = await secure.encryptStringAsync(key);
    if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw Error();
    return encrypted.toString('base64');
  } catch {
    throw Error('MODEL_KEYCHAIN_UNAVAILABLE');
  }
}

async function decryptKey(secure, saved) {
  if (!saved.cipher) {
    if (saved.keyRequired) throw Error('MODEL_KEY_REQUIRED');
    return;
  }
  try {
    const { result } = await secure.decryptStringAsync(Buffer.from(saved.cipher, 'base64'));
    if (typeof result !== 'string' || !result) throw Error();
    return result;
  } catch {
    throw Error('MODEL_KEYCHAIN_UNAVAILABLE');
  }
}

export async function saveServiceSettings(secure, options, { directory = stateRoot(), environment = process.env } = {}) {
  const { endpoint, model, contextTokens, key = '', clearKey = false, allowImages } = options ?? {};
  if ([endpoint, model, key].some(value => typeof value !== 'string') ||
      endpoint.length > 2048 || model.length > 200 || key.length > 4096 ||
      /[\x00-\x1f\x7f]/.test(endpoint + model) || /[^!-~]/.test(key.trim()) ||
      typeof clearKey !== 'boolean' || typeof allowImages !== 'boolean' || (clearKey && key.trim()))
    throw Error('INVALID_MODEL_SETTINGS');

  const saved = await savedHostSettings(directory);
  const current = serviceSettings(saved, environment);
  if ((current.modelFromEnv && (current.endpoint !== endpoint || current.model !== model || key || clearKey)) ||
      (current.contextFromEnv && current.contextTokens !== contextTokens) ||
      (current.imagesFromEnv && current.allowImages !== allowImages))
    throw Error('MODEL_SETTINGS_FROM_ENV');

  if (current.modelFromEnv) {
    if (current.imagesFromEnv) return current;
    saved.environmentImages = allowImages ? { endpoint, model } : undefined;
  } else {
    let config, cipher;
    if (endpoint.trim() || model.trim()) {
      // Validate before accessing the keychain. A stored credential only follows
      // an unchanged base URL, including the provider's path.
      config = inspectModel(endpoint.trim(), model.trim(), contextTokens);
      if (key.trim()) cipher = await encryptKey(secure, key.trim());
      else if (!clearKey && config.baseURL === current.endpoint) {
        await decryptKey(secure, saved);
        cipher = saved.cipher;
      }
      if (config.keyEnv && !cipher) throw Error('MODEL_KEY_REQUIRED');
    } else if (key.trim() || (!current.contextFromEnv && contextTokens !== undefined)) {
      throw Error('INVALID_MODEL_SETTINGS');
    }
    saved.endpoint = config?.baseURL;
    saved.model = config?.model;
    saved.cipher = cipher;
    saved.keyRequired = !!cipher;
    if (!current.contextFromEnv) saved.contextTokens = contextTokens;
    if (!current.imagesFromEnv) saved.allowImages = allowImages;
    else if (current.endpoint !== (saved.endpoint ?? '') || current.model !== (saved.model ?? ''))
      saved.allowImages = false;
  }
  try {
    await writeJSON(directory, filename, saved);
  } catch {
    throw Error('SERVICE_SETTINGS_WRITE_FAILED');
  }
  return serviceSettings(saved, environment);
}

export async function serviceEnvironment(secure, {
  environment = process.env,
  directory = stateRoot(),
  configure = configureHost,
  strict = false,
} = {}) {
  const child = { ...environment };
  delete child.OMU_API_TOKEN;
  const saved = await savedHostSettings(directory, strict);
  if (!child.OMU_IOS_TEAM_ID && !child.OMU_IOS_XCCONFIG && /^[A-Z0-9]{10}$/.test(saved.team ?? ''))
    child.OMU_IOS_TEAM_ID = saved.team;
  if (!child.OMU_WDA_BUNDLE_ID && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(saved.bundle ?? ''))
    child.OMU_WDA_BUNDLE_ID = saved.bundle;
  await configure(child);

  try {
    // Read the same environment as the editor. Spreading process.env into
    // an ordinary object loses Windows' case-insensitive name lookup.
    const settings = serviceSettings(saved, environment);
    if (!settings.modelFromEnv && (settings.endpoint || settings.model)) {
      const secret = await decryptKey(secure, saved);
      const config = validateModel({
        baseURL: settings.endpoint, model: settings.model, apiKeyEnv: secret ? savedKeyName : undefined,
        contextTokens: settings.contextTokens,
      }, secret ? { [savedKeyName]: secret } : {});
      child.OMU_MODEL_BASE_URL = config.baseURL;
      child.OMU_MODEL = config.model;
      if (config.contextTokens && !settings.contextFromEnv) child.OMU_MODEL_CONTEXT_TOKENS = String(config.contextTokens);
      if (secret) {
        child.OMU_MODEL_KEY_ENV = savedKeyName;
        child[savedKeyName] = secret;
      }
    }
    if (settings.allowImages && !settings.imagesFromEnv) child.OMU_ALLOW_MODEL_IMAGES = 'true';
  } catch (error) {
    if (strict) throw error;
    // Startup can still discover Ollama, without granting it a failed provider's permission.
    delete child.OMU_ALLOW_MODEL_IMAGES;
  }
  return child;
}
