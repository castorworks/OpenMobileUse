import { ApiClient } from '../../../dist/api/client.js';
import { request } from 'node:http';
import { discoverLocalConnection } from '../../../dist/service/local-connection.js';
import { serviceVersionWarning } from '../../../dist/service/version.js';
import { readServiceSettings, saveServiceSettings } from '../service/environment.mjs';
import { ensureLocalService, restartLocalService } from '../service/local-service.mjs';
import { canRestartService } from '../service/upgrade.mjs';
import { androidSetupStatus, androidToolchain } from '../setup/android-sdk.mjs';
import { nativeText } from '../i18n.mjs';
import { errorCode, listItems } from './requests.mjs';

const recoverableConnectionErrors = new Set([
  'API_UNREACHABLE', 'API_TIMEOUT', 'UNAUTHORIZED', 'API_TOKEN_REQUIRED', 'SERVICE_DRAINING', 'SERVICE_UNAVAILABLE',
]);

// Switching between Ollama discovery and an explicit model changes the profile ID.
function updatedSelection({ model, useImages }, profiles) {
  if (!Array.isArray(profiles)) throw Error('API_INVALID_RESPONSE');
  const chosen = profiles.find(item => item.id === model);
  return {
    model: chosen?.id ?? '',
    useImages: useImages && (chosen ?? profiles[0])?.allowsImages === true,
  };
}

// Short, serialized loopback writes can spend a Windows timer tick waiting
// for fetch to dispatch. Send both the instance check and touch immediately
// on keep-alive HTTP. Never follow redirects or retry a lost response.
function localTouchRequest(url, { signal, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { signal, method, headers: headers && Object.fromEntries(headers) }, async response => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          if ((size += chunk.length) > 256 * 1024) throw Error('API_INVALID_RESPONSE');
          chunks.push(chunk);
        }
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
}

function createApiClient(config) {
  const { baseURL, stateDirectory } = config;
  if (!stateDirectory) return new ApiClient(config);
  const origin = new URL(baseURL).origin;
  return new ApiClient({ ...config, fetch: async (url, options) => {
    const send = url.pathname.endsWith('/preview/touch') ? localTouchRequest : fetch;
    // A detached daemon's old port can later belong to another process.
    const connection = await discoverLocalConnection(stateDirectory, { signal: options.signal, fetch: send });
    if (!connection || new URL(connection.url).origin !== origin) throw Error('API_UNREACHABLE');
    return send(url, options);
  } });
}

// One connection generation owns a single API client and abort signal.
// Changing endpoints invalidates all work associated with the old client.
export class WorkbenchConnection {
  lifecycle = new AbortController();
  closing = false;
  capabilities = null;
  connectionStatus = 'idle';
  disconnectVersion = 0;
  localReady = false;
  localStarted = false;
  pendingUpgrade = undefined;

  constructor(emit, preferences, options, onReset) {
    this.preferences = preferences;
    this.onReset = onReset;
    this.emit = emit;
    this.http = options.api;
    this.hasInjectedApi = !!options.api;
    this.makeClient = options.createClient || createApiClient;
    this.launchLocal = options.ensureLocalService || ensureLocalService;
    this.restartLocal = options.restartLocalService || restartLocalService;
    this.localOptions = options.localServiceOptions || {};
    this.secure = options.secure || this.preferences.secure;
  }

  get language() {
    return this.preferences.language ?? 'zh-CN';
  }

  context() {
    this.lifecycle.signal.throwIfAborted();
    this.http ??= this.makeClient(this.preferences.clientConfig());
    return { api: this.http, signal: this.lifecycle.signal };
  }

  config() {
    return {
      ...this.preferences.config(), modelProfiles: this.capabilities?.modelProfiles || [],
      connectionStatus: this.connectionStatus, connectionError: this.connectionError,
      serviceWarning: this.serviceWarning,
    };
  }

  get serviceWarning() {
    if (this.pendingUpgrade && this.automatic()) return 'SERVICE_UPGRADE_PENDING';
    if (this.capabilities && this.automatic()) return serviceVersionWarning(this.capabilities);
  }

  updateCapabilities(capabilities) {
    const previous = this.serviceWarning;
    this.capabilities = capabilities;
    if (previous !== this.serviceWarning && this.connectionStatus === 'online')
      this.emit({ type: 'connection', config: this.config() });
  }

  async setLanguage(language) {
    await this.preferences.saveLanguage(language);
    return this.config();
  }

  automatic() {
    return !this.hasInjectedApi && this.preferences.config().mode === 'local';
  }

  connection(status, error, reconnected = false) {
    if (status === this.connectionStatus && error === this.connectionError && !reconnected) return;
    if (reconnected || status === 'offline' || status === 'connecting') this.disconnectVersion++;
    this.connectionStatus = status;
    this.connectionError = error;
    this.emit({ type: 'connection', config: this.config(), reconnected });
  }

  async ensureConnection(force = false) {
    if (!this.automatic()) return this.context();
    if (this.connecting) return this.connecting;
    if (!force && this.localReady) return this.context();
    return this.connectLocal();
  }

  async connectLocal(restart) {
    if (this.connecting) throw Error('LOCAL_SERVICE_BUSY');
    const attempt = this.openLocal(restart);
    this.connecting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connecting === attempt) this.connecting = undefined;
    }
  }

  async openLocal(restart) {
    const signal = this.lifecycle.signal;
    const reconnected = this.localReady || this.connectionStatus === 'offline';
    const upgradeTarget = this.pendingUpgrade;
    const polling = !restart && this.localReady && !!upgradeTarget;
    // Preserve the preview until the old service has confirmed an idle shutdown.
    if (!polling && !restart) this.connection('connecting');
    const options = {
      ...this.localOptions, secure: this.secure, signal,
      onRestart: () => {
        if (signal.aborted) return;
        this.pendingUpgrade = undefined;
        this.localStarted = true;
        this.connection('connecting');
      },
    };
    try {
      const local = restart
        ? await this.restartLocal(this.preferences, {
          ...options, instanceId: this.instanceId, beforeRestart: restart.beforeRestart,
        })
        : await this.launchLocal(this.preferences, {
          ...options, allowUpgrade: !this.localStarted || !!upgradeTarget, upgradeTarget,
        });
      signal.throwIfAborted();
      const previous = this.preferences.clientConfig();
      if (this.localReady && previous.stateDirectory && local.stateDirectory !== previous.stateDirectory)
        throw Error('LOCAL_SERVICE_STATE_CHANGED');
      if (polling && local.pendingUpgrade && previous.baseURL === local.baseURL && previous.token === local.token)
        return this.context();
      const selection = restart && updatedSelection(restart, local.capabilities.modelProfiles);
      await this.preferences.configureLocal(local, signal, selection);
      signal.throwIfAborted();
      if (!this.automatic()) throw Error('CANCELLED');
      const next = this.preferences.clientConfig();
      this.instanceId = local.instanceId;
      this.pendingUpgrade = local.pendingUpgrade;
      this.capabilities = local.capabilities ?? null;
      if (previous.baseURL !== next.baseURL || previous.token !== next.token || upgradeTarget || restart) this.http = undefined;
      this.localReady = true;
      this.localStarted = true;
      this.connection('online', undefined, reconnected);
      return this.context();
    } catch (error) {
      const code = errorCode(error);
      if (!signal.aborted && (!restart || this.connectionStatus === 'connecting' || code === 'LOCAL_SERVICE_INSTANCE_CHANGED')) {
        this.localReady = false;
        this.connection('offline', code);
      }
      throw error;
    }
  }

  async checkLocal() {
    if (!this.automatic() || this.closing || this.connecting || this.checkingLocal) return;
    this.checkingLocal = true;
    const { api, signal } = this.context();
    try {
      if (!this.localReady || this.pendingUpgrade) await this.ensureConnection(true);
      else {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
        await api.json('/readyz', { signal: deadline });
      }
    } catch (error) {
      if (!signal.aborted && this.http === api && this.localReady && recoverableConnectionErrors.has(errorCode(error)))
        await this.ensureConnection(true);
    } finally {
      this.checkingLocal = false;
    }
  }

  startConnectionMonitor() {
    if (this.connectionTimer) return;
    const check = () => { void this.checkLocal().catch(() => {}); };
    this.connectionTimer = setInterval(check, 5000);
    this.connectionTimer.unref();
    check();
  }

  canRecover(error) {
    return this.automatic() && recoverableConnectionErrors.has(errorCode(error));
  }

  async recoverConnection(api, signal, error) {
    if (signal.aborted || !this.canRecover(error)) throw error;
    const current = this.context().api;
    if (current !== api && this.localReady) return current;
    return (await this.ensureConnection(true)).api;
  }

  async serviceSettings() {
    if (!this.automatic()) throw Error('LOCAL_SERVICE_NOT_MANAGED');
    const { signal } = await this.ensureConnection();
    signal.throwIfAborted();
    if (!canRestartService(this.capabilities)) throw Error('LOCAL_SERVICE_NOT_MANAGED');
    return readServiceSettings();
  }

  async saveSettings(options) {
    if (this.restarting) throw Error('LOCAL_SERVICE_BUSY');
    if (options.service !== undefined) {
      if (options.mode !== 'local' || !this.automatic()) throw Error('LOCAL_SERVICE_NOT_MANAGED');
      const { model, useImages } = this.preferences.validate(options);
      let saved = false;
      this.restarting = true;
      try {
        const { signal } = await this.ensureConnection();
        signal.throwIfAborted();
        if (!this.automatic() || !canRestartService(this.capabilities)) throw Error('LOCAL_SERVICE_NOT_MANAGED');
        await this.connectLocal({
          model, useImages,
          beforeRestart: async () => {
            signal.throwIfAborted();
            await saveServiceSettings(this.secure, options.service);
            saved = true;
          },
        });
        return this.config();
      } catch (error) {
        if (saved && errorCode(error) === 'LOCAL_SERVICE_BUSY') throw Error('SERVICE_SETTINGS_SAVED_BUSY');
        throw error;
      } finally {
        this.restarting = false;
      }
    }
    const mode = this.preferences.config().mode;
    const previous = this.preferences.clientConfig();
    await this.preferences.save(options);
    const next = this.preferences.clientConfig();
    if (mode !== this.preferences.config().mode || previous.baseURL !== next.baseURL || previous.token !== next.token) {
      this.lifecycle.abort(Error('CANCELLED'));
      this.lifecycle = new AbortController();
      this.onReset();
      this.http = undefined;
      this.capabilities = null;
      this.connecting = undefined;
      this.localReady = false;
      this.localStarted = false;
      this.instanceId = undefined;
      this.pendingUpgrade = undefined;
      this.connection('idle');
    }
    return this.config();
  }

  async diagnoseService() {
    const { api, signal: lifecycle } = this.context();
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(8000)]);
    const probes = [
      ['diagnosisHttp', '/healthz'], ['diagnosisReadiness', '/readyz'], ['diagnosisCapabilities', '/api/capabilities'],
    ];
    const checks = await Promise.all(probes.map(async ([labelKey, path]) => {
      const label = nativeText(this.language, labelKey);
      try {
        const result = await api.json(path, { signal });
        const rows = [{ label, labelKey, status: result.status || 'ok' }];
        if (path === '/api/capabilities') {
          this.updateCapabilities(result);
          if (this.serviceWarning) rows.push({ labelKey: 'serviceVersion', status: this.serviceWarning });
          for (const driver of result.drivers) rows.push({
            label: driver.platform, status: driver.available ? 'ok' : driver.code || 'TOOL_NOT_FOUND',
          });
        }
        return rows;
      } catch (error) {
        return [{ label, labelKey, status: errorCode(error) }];
      }
    }));
    return checks.flat();
  }

  async devices(mode) {
    if (mode === 'monitor') {
      const { api, signal } = this.context();
      const supported = this.capabilities?.deviceMonitor === true;
      const rows = await listItems(api, '/api/devices', {
        query: supported ? { monitor: 'true' } : { refresh: 'true' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(supported ? 3000 : 10000)]),
      });
      signal.throwIfAborted();
      return { devices: rows.map(desktopDevice) };
    }
    let context = await this.ensureConnection();
    const read = ({ api, signal }) => Promise.all([
      listItems(api, '/api/devices', { query: { refresh: 'true' }, signal }), api.json('/api/capabilities', { signal }),
    ]);
    let rows, capabilities;
    try {
      [rows, capabilities] = await read(context);
    } catch (error) {
      if (context.signal.aborted || !this.canRecover(error)) {
        if (!context.signal.aborted) this.connection('offline', errorCode(error));
        throw error;
      }
      context = await this.ensureConnection(true);
      try {
        [rows, capabilities] = await read(context);
      } catch (retryError) {
        if (!context.signal.aborted) this.connection('offline', errorCode(retryError));
        throw retryError;
      }
    }
    this.updateCapabilities(capabilities);
    this.connection('online');
    const unavailable = capabilities.drivers.filter((driver) => !driver.available);
    return {
      supportsAntiIdle: capabilities.antiIdle === true,
      supportsMonitor: capabilities.deviceMonitor === true,
      devices: rows.map(desktopDevice),
      unavailable: unavailable.map((driver) => driver.platform),
      scanErrors: Object.fromEntries(unavailable.map((driver) => [driver.platform, driver.code || 'TOOL_NOT_FOUND'])),
      androidSetup: this.preferences.config().local ? androidSetupStatus(androidToolchain(), this.language) : null,
      modelProfiles: capabilities.modelProfiles,
    };
  }

  shutdown() {
    this.closing = true;
    clearInterval(this.connectionTimer);
    this.lifecycle.abort(Error('CANCELLED'));
  }
}

function desktopDevice(row) {
  return { ...row, model: row.name, available: row.state === 'available' };
}
