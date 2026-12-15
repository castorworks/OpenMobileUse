import { ApiClient } from '../../../dist/api/client.js';
import { discoverLocalConnection } from '../../../dist/service/local-connection.js';
import { serviceVersionWarning } from '../../../dist/service/version.js';
import { androidSetupStatus, androidToolchain } from '../setup/android-sdk.mjs';
import { nativeText } from '../i18n.mjs';
import { errorCode, listItems } from './requests.mjs';

const recoverableConnectionErrors = new Set([
  'API_UNREACHABLE', 'API_TIMEOUT', 'UNAUTHORIZED', 'API_TOKEN_REQUIRED', 'SERVICE_DRAINING', 'SERVICE_UNAVAILABLE',
]);

function createApiClient(config) {
  const { baseURL, stateDirectory } = config;
  if (!stateDirectory) return new ApiClient(config);
  const origin = new URL(baseURL).origin;
  return new ApiClient({ ...config, fetch: async (url, options) => {
    // A detached daemon's old port can later belong to another process.
    const connection = await discoverLocalConnection(stateDirectory, { signal: options.signal });
    if (!connection || new URL(connection.url).origin !== origin) throw Error('API_UNREACHABLE');
    return fetch(url, options);
  } });
}

// One connection generation owns a single API client and abort signal.
// Changing endpoints invalidates all work associated with the old client.
export class WorkbenchConnection {
  lifecycle = new AbortController();
  closing = false;
  capabilities = null;
  connectionStatus = 'idle';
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
    this.launchLocal = options.ensureLocalService || (async (preferences, settings) => {
      const { ensureLocalService } = await import('../service/local-service.mjs');
      return ensureLocalService(preferences, settings);
    });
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
    this.connectionStatus = status;
    this.connectionError = error;
    this.emit({ type: 'connection', config: this.config(), reconnected });
  }

  async ensureConnection(force = false) {
    if (!this.automatic()) return this.context();
    if (this.connecting) return this.connecting;
    if (!force && this.localReady) return this.context();
    if (!this.connecting) {
      const signal = this.lifecycle.signal;
      const reconnected = this.localReady || this.connectionStatus === 'offline';
      const upgradeTarget = this.pendingUpgrade;
      // Polling a busy service must not reset previews or trigger a device scan.
      const polling = this.localReady && !!upgradeTarget;
      if (!polling) this.connection('connecting');
      const attempt = (async () => {
        try {
          const local = await this.launchLocal(this.preferences, {
            ...this.localOptions, secure: this.secure, signal,
            allowUpgrade: !this.localStarted || !!upgradeTarget, upgradeTarget,
            onRestart: () => {
              if (signal.aborted) return;
              this.pendingUpgrade = undefined;
              this.localStarted = true;
              this.connection('connecting');
            },
          });
          signal.throwIfAborted();
          const previous = this.preferences.clientConfig();
          if (this.localReady && previous.stateDirectory && local.stateDirectory !== previous.stateDirectory)
            throw Error('LOCAL_SERVICE_STATE_CHANGED');
          if (polling && local.pendingUpgrade && previous.baseURL === local.baseURL && previous.token === local.token)
            return this.context();
          await this.preferences.configureLocal(local, signal);
          signal.throwIfAborted();
          if (!this.automatic()) throw Error('CANCELLED');
          const next = this.preferences.clientConfig();
          this.pendingUpgrade = local.pendingUpgrade;
          this.capabilities = local.capabilities ?? null;
          if (previous.baseURL !== next.baseURL || previous.token !== next.token || upgradeTarget) this.http = undefined;
          this.localReady = true;
          this.localStarted = true;
          this.connection('online', undefined, reconnected);
          return this.context();
        } catch (error) {
          if (!signal.aborted) {
            this.localReady = false;
            this.connection('offline', errorCode(error));
          }
          throw error;
        }
      })();
      this.connecting = attempt;
      void attempt.finally(() => {
        if (this.connecting === attempt) this.connecting = undefined;
      }).catch(() => {});
    }
    return this.connecting;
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
      if (!signal.aborted && this.localReady && recoverableConnectionErrors.has(errorCode(error)))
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

  async saveSettings(options) {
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

  async devices() {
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
      devices: rows.map((row) => ({ ...row, model: row.name, available: row.state === 'available' })),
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
