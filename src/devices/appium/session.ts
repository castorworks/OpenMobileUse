import { observationFailure, observationSignal } from '../../execution/observation.js';
import { pointInView, type Step, type View } from '../../execution/step-model.js';
import { motionPoints, type Motion } from '../gestures.js';
import type { AndroidHierarchy } from '../android/visual.js';
import { ActionRejected, type Dispatch } from '../session.js';
import { appiumEndpoint, AppiumError, elementKey, lostElement, observed, request, type Locator } from './protocol.js';

export type Family = 'android' | 'ios';
type Touch = Motion | Extract<Step, { point: unknown }>;
// Platform adapters may refresh evidence, but cannot call the driver's write API.
export type DeviceProbes = {
  readonly snapshot: () => Promise<View>;
  readonly foregroundApp: () => Promise<string>;
  readonly checkLock: () => Promise<void>;
};

export type WebDriverOptions = {
  androidHierarchy?: AndroidHierarchy;
  endpoint?: string;
  systemPort?: number;
  wdaLocalPort?: number;
  mjpegServerPort?: number;
  connectTimeoutMs?: number;
  newCommandTimeoutSeconds?: number;
  waitForIdleTimeoutMs?: number;
  disableAutoLaunch?: boolean;
};

// One W3C session per physical phone. Mutating commands are dispatched only by
// the guarded action that owns them. Observation retries never repeat a write.
export class AppiumSession {
  private constructor(
    readonly platform: Family,
    readonly id: string,
    readonly sessionId: string,
    readonly url: string,
    readonly dispatch: Dispatch,
  ) {}

  static async open(
    platform: Family,
    id: string,
    dispatch: Dispatch,
    mode: 'settings' | 'foreground',
    options: WebDriverOptions,
    capabilities: Record<string, unknown>,
  ) {
    const base = appiumEndpoint(options.endpoint);
    const caps: Record<string, unknown> = {
      ...capabilities,
      'appium:udid': id,
      'appium:noReset': true,
      'appium:newCommandTimeout': options.newCommandTimeoutSeconds ?? 90,
    };
    if (mode === 'foreground' || options.disableAutoLaunch) caps['appium:autoLaunch'] = false;
    if (options.mjpegServerPort !== undefined) caps['appium:mjpegServerPort'] = options.mjpegServerPort;
    const sessions = base.href.replace(/\/$/, '') + '/session';
    const { sessionId } = await request<{ sessionId: string }>(
      sessions,
      'POST',
      { capabilities: { alwaysMatch: caps, firstMatch: [{}] } },
      options.connectTimeoutMs ?? 240000,
    );
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('APPIUM_SESSION_UNAVAILABLE');
    return new AppiumSession(platform, id, sessionId, sessions + '/' + encodeURIComponent(sessionId), dispatch);
  }

  static async closeSession(endpoint: string, sessionId: string, timeoutMs?: number) {
    const url = appiumEndpoint(endpoint).href.replace(/\/$/, '') + '/session/' + encodeURIComponent(sessionId);
    try {
      await request(url, 'DELETE', undefined, timeoutMs);
    } catch (error) {
      if (!(error instanceof AppiumError && error.code === 'invalid session id')) throw error;
    }
  }

  // Share only the transport. A gesture must always use its own device lock,
  // cancellation checks and dispatch journal.
  withDispatch(dispatch: Dispatch) {
    return new AppiumSession(this.platform, this.id, this.sessionId, this.url, dispatch);
  }

  mobile<T>(name: string, args: object = {}) {
    const read = ['getCurrentActivity', 'getCurrentPackage', 'activeAppInfo', 'isLocked', 'listApps'].includes(name);
    return request<T>(this.url + '/execute/sync', 'POST', { script: 'mobile: ' + name, args: [args] },
      undefined, read ? observationSignal() : undefined);
  }

  async screenshot() {
    const image = await observed(request<string>(this.url + '/screenshot', 'GET'));
    if (typeof image !== 'string' || !image)
      throw observationFailure('SCREENSHOT_UNAVAILABLE', 'APPIUM_SCREENSHOT_EMPTY');
    return Buffer.from(image, 'base64');
  }

  async touch(step: Touch, view: View, verify?: () => Promise<boolean>,
    operation: Touch['kind'] | 'dismissLockScreen' = step.kind) {
    const { from, to } = 'from' in step ? motionPoints(view, step) : { from: pointInView(view, step.point) };
    const actions: object[] = [
      { type: 'pointerMove', duration: 0, origin: 'viewport', ...from },
      { type: 'pointerDown', button: 0 },
    ];
    if ('from' in step) {
      if (step.kind === 'drag') actions.push({ type: 'pause', duration: 800 });
      actions.push({ type: 'pointerMove', duration: step.duration, origin: 'viewport', ...to });
    } else {
      actions.push({ type: 'pause', duration: step.kind === 'longPress' ? step.duration : 70 });
      // Both taps share a single request and dispatch receipt.
      if (step.kind === 'doubleTap') actions.push(
        { type: 'pointerUp', button: 0 },
        { type: 'pause', duration: 90 },
        { type: 'pointerDown', button: 0 },
        { type: 'pause', duration: 70 },
      );
    }
    actions.push({ type: 'pointerUp', button: 0 });
    await this.dispatch(operation, () =>
      request(this.url + '/actions', 'POST', {
        actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }],
      }), verify,
    );
  }

  async recentApps(view: View, verify?: () => Promise<boolean>) {
    if (this.platform === 'android')
      return this.dispatch('recentApps', () => this.mobile('pressKey', { keycode: 187 }), verify);
    // On gesture-navigation iPhones hold at the end of the upward drag.
    // Releasing immediately would request Home.
    const actions = [
      { type: 'pointerMove', duration: 0, origin: 'viewport', ...pointInView(view, { x: .5, y: 1 }) },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: 410, origin: 'viewport', ...pointInView(view, { x: .5, y: .48 }) },
      { type: 'pause', duration: 550 },
      { type: 'pointerUp', button: 0 },
    ];
    await this.dispatch('recentApps', () => request(this.url + '/actions', 'POST', {
      actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }],
    }), verify);
  }

  async elementURLs(locator: Locator) {
    const hits = await observed(request<Record<string, string>[]>(this.url + '/elements', 'POST', locator));
    return hits.map((hit) => {
      const id = hit[elementKey];
      if (typeof id !== 'string' || !id) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
      return this.url + '/element/' + encodeURIComponent(id);
    });
  }

  async elementURL(locator: Locator) {
    const hits = await this.elementURLs(locator);
    if (hits.length !== 1) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
    return hits[0];
  }

  async click(url: string) {
    try {
      await request(url + '/click', 'POST', {});
    } catch (error) {
      if (lostElement(error)) throw new ActionRejected('STALE_OBSERVATION');
      throw error;
    }
  }

  async close() {
    await request(this.url, 'DELETE');
  }
}
