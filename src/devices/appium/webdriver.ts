import {
  checkDeviceLock, isAppIdentifier, type Control, type InstalledApp, type LaunchStep, type Step, type StepDevice, type View,
} from '../../execution/step-model.js';
import type { Device, Move, Screen } from '../../features/bluetooth/navigation.js';
import { commentCloseTarget, commentVideo, type CommentVideo } from '../../features/video/comment-panel.js';
import { nodeXPath, xmlControls } from '../../perception/layout/native.js';
import { androidFocusedInput } from '../android/focused-input.js';
import { AndroidAdapter, androidCapabilities } from '../android/adapter.js';
import { AndroidHierarchy } from '../android/visual.js';
import { androidTitle, classifyAndroidSettings } from '../android/settings.js';
import { androidTapURL, closeCommentPanel } from '../android/tap.js';
import { IOSAdapter, iosCapabilities } from '../ios/adapter.js';
import { classifyIOSSettings } from '../ios/settings.js';
import type { Dispatch } from '../session.js';
import { dismissKeyboard, writeInput } from './input.js';
import { observed, request } from './protocol.js';
import { AppiumSession, type DeviceProbes, type Family, type WebDriverOptions } from './session.js';
import { other, type SettingsView } from './settings.js';

export { appiumEndpoint } from './protocol.js';
export type { WebDriverOptions } from './session.js';

export function classifyXml(platform: Family, source: string): SettingsView {
  return platform === 'ios' ? classifyIOSSettings(source) : classifyAndroidSettings(source);
}

export class WebDriver implements Device, StepDevice {
  readonly platform: Family;
  readonly id: string;
  readonly sessionId: string;
  private readonly adapter: AndroidAdapter | IOSAdapter;
  private bridgeFrame?: View;
  readonly screen: AndroidAdapter['screen'] | IOSAdapter['screen'];
  commentOrigin?: CommentVideo;
  readonly focusedInput?: StepDevice['focusedInput'];

  private constructor(private readonly session: AppiumSession, private readonly hierarchy = new AndroidHierarchy()) {
    this.platform = session.platform;
    this.id = session.id;
    this.sessionId = session.sessionId;
    const probes: DeviceProbes = {
      snapshot: () => this.snapshot(),
      foregroundApp: () => this.foregroundApp(),
      checkLock: () => checkDeviceLock(this),
    };
    this.adapter = session.platform === 'ios'
      ? new IOSAdapter(session, probes)
      : new AndroidAdapter(session, probes, (...args) => this.screenShell(...args));
    this.screen = this.adapter.screen;
    if (this.adapter instanceof AndroidAdapter) this.focusedInput = androidFocusedInput(this.adapter);
  }

  static async open(
    platform: Family,
    id: string,
    dispatch: Dispatch,
    mode: 'settings' | 'foreground' = 'settings',
    optionsOrTimeout: WebDriverOptions | number = {},
    legacyIdleTimeoutMs?: number,
  ) {
    const options: WebDriverOptions = typeof optionsOrTimeout === 'number'
      ? { newCommandTimeoutSeconds: optionsOrTimeout }
      : optionsOrTimeout;
    const capabilities = platform === 'ios'
      ? iosCapabilities(mode, options)
      : androidCapabilities(options, legacyIdleTimeoutMs);
    return new WebDriver(await AppiumSession.open(platform, id, dispatch, mode, options, capabilities), options.androidHierarchy);
  }

  static closeSession(endpoint: string, sessionId: string, timeoutMs?: number) {
    return AppiumSession.closeSession(endpoint, sessionId, timeoutMs);
  }

  withDispatch(dispatch: Dispatch) {
    return new WebDriver(this.session.withDispatch(dispatch), this.hierarchy);
  }

  deferHierarchyRetry() {
    if (this.platform === 'android') this.hierarchy.deferRetry(this.id);
  }

  private screenShell(...args: string[]) {
    if (!(this.adapter instanceof AndroidAdapter)) throw Error('ANDROID_UNAVAILABLE');
    return this.adapter.shell(args, 4000);
  }

  private gestureDisplay() {
    if (!(this.adapter instanceof AndroidAdapter)) throw Error('ANDROID_UNAVAILABLE');
    return this.adapter.shell(['dumpsys', 'window', 'displays']).catch(() => {
      throw Error('COMMENT_CLOSE_POINT_UNAVAILABLE');
    });
  }

  async isLocked() {
    if (this.adapter instanceof AndroidAdapter && this.adapter.usingBridge) {
      const state = await this.adapter.screen.getLockState();
      if (state.lock === 'unknown' || state.power === 'unknown') throw Error('LOCK_STATE_UNAVAILABLE');
      return state.lock !== 'unlocked' || state.power !== 'awake';
    }
    const locked = await this.session.mobile<unknown>('isLocked');
    if (typeof locked !== 'boolean') throw Error('LOCK_STATE_UNAVAILABLE');
    return locked;
  }

  async listApps({ includeNames = false } = {}): Promise<InstalledApp[]> {
    type AppInfo = { CFBundleDisplayName?: string; CFBundleName?: string; label?: string; displayName?: string };
    const options = this.adapter instanceof AndroidAdapter ? { user: await this.adapter.currentUser() } : this.adapter.listOptions;
    const result = await this.session.mobile<Record<string, AppInfo> | string[]>('listApps', options);
    const apps: InstalledApp[] = [];
    if (Array.isArray(result)) {
      // Older UiAutomator2 drivers return just the package names.
      for (const id of new Set(result)) if (isAppIdentifier(id)) apps.push({ id });
    } else if (result && typeof result === 'object') {
      for (const [id, info] of Object.entries(result)) {
        if (!isAppIdentifier(id) || !info || typeof info !== 'object') continue;
        const names = this.platform === 'android' ? [info.displayName, info.label] : [info.CFBundleDisplayName, info.CFBundleName];
        const name = names.find((label) => typeof label === 'string' && label.trim())?.trim();
        apps.push(name ? { id, name } : { id });
      }
    }
    if (!apps.length) throw Error('APP_LIST_UNAVAILABLE');
    if (includeNames && this.adapter instanceof AndroidAdapter && 'user' in options && apps.some(app => !app.name)) {
      const labels = await this.adapter.launcherNames(options.user);
      for (const app of apps) {
        const label = labels.get(app.id);
        if (!app.name && label) app.name = label;
      }
    }
    return apps;
  }

  async foregroundApp() {
    const app = await observed(this.adapter.foregroundApp());
    if (!app) throw new Error('FOREGROUND_APP_UNAVAILABLE');
    return app;
  }

  goHome(signal?: AbortSignal) {
    return this.adapter.goHome(signal);
  }

  async launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal) {
    if (!isAppIdentifier(step.app)) throw new Error('INVALID_APP_ID');
    return this.adapter.launch(step, guard, signal);
  }

  async observe(): Promise<SettingsView> {
    if (await this.foregroundApp() !== this.adapter.settings) return other;
    return classifyXml(this.platform, await observed(request<string>(this.session.url + '/source', 'GET')));
  }

  settingsScreen(view: View): Screen {
    return view.app === this.adapter.settings && typeof view.layout === 'string'
      ? classifyXml(this.platform, view.layout)
      : other;
  }

  async snapshot(): Promise<View> {
    const view = await observed(this.readSnapshot());
    if (this.platform === 'android') this.commentOrigin = commentVideo(view, this.commentOrigin);
    return view;
  }

  private async rotation() {
    const current = await request<{ z: number } | null>(this.session.url + '/rotation', 'GET');
    if (!current || !Number.isFinite(current.z)) throw new Error('DISPLAY_ROTATION_UNAVAILABLE');
    return current.z;
  }

  private async describeWindow(): Promise<View> {
    if (this.adapter instanceof AndroidAdapter && this.adapter.usingBridge) {
      const verified = await this.adapter.recheckBridgeWindow();
      if (verified) return verified;
    }
    const app = await this.foregroundApp();
    const angle = await this.rotation();
    const rect = await request<{ width: number; height: number } | null>(
      this.session.url + '/window/rect',
      'GET',
    );
    if (
      !rect ||
      !Number.isInteger(rect.width) ||
      rect.width <= 0 ||
      !Number.isInteger(rect.height) ||
      rect.height <= 0
    )
      throw new Error('DISPLAY_GEOMETRY_UNAVAILABLE');
    const { width, height } = rect;
    const window = this.platform === 'android' ? await this.session.mobile<string>('getCurrentActivity') : app;
    return { app, window, width, height, rotation: angle, controls: [], layout: null };
  }

  private async readSnapshot(): Promise<View> {
    if (this.adapter instanceof AndroidAdapter) {
      const adapter = this.adapter;
      this.bridgeFrame = undefined;
      let local = false;
      const current = await this.hierarchy.read(adapter, () => this.describeWindow(), async (view, localIdentity) => {
        if (localIdentity) {
          await adapter.checkBridgeForeground({ ...view, windowIdentity: localIdentity });
          local = true;
          return;
        }
        if (view.app !== await this.foregroundApp()) throw Error('STALE_OBSERVATION: ANDROID_VISUAL_APP_CHANGED');
        if (view.rotation !== await this.rotation()) throw Error('STALE_OBSERVATION: ANDROID_VISUAL_ROTATION_CHANGED');
        const activity = await this.session.mobile<string>('getCurrentActivity');
        // The first healthy hierarchy after a bridge read can have the
        // fully qualified WindowManager name and Appium's short form.
        const full = (name: string) => name?.startsWith('.') ? view.app + name : name;
        if (!activity || full(view.window) !== full(activity))
          throw Error('STALE_OBSERVATION: ANDROID_VISUAL_ACTIVITY_CHANGED');
      });
      // Foreground verification runs concurrently with pixel and safety checks.
      // Only their combined success grants a single bridge gesture on this frame.
      if (local) this.bridgeFrame = current;
      else adapter.clearBridge();
      return current;
    }
    const view = await this.describeWindow();
    const { app, width, height } = view;
    const layout = await request<string>(this.session.url + '/source', 'GET');
    if (app !== (await this.foregroundApp()) || view.rotation !== (await this.rotation()))
      throw new Error('STALE_OBSERVATION');
    const controls = xmlControls(this.platform, layout, app, width, height);
    await this.adapter.resolveFocus(controls);
    // Only visible elements survive xmlControls. A safe area or a notch
    // alone doesn't tell us whether iOS is showing the status bar.
    const bars = controls.filter(c => c.role === 'XCUIElementTypeStatusBar');
    const bar = bars.length === 1 && bars[0].bounds;
    if (bar && bar.x === 0 && bar.y === 0 && bar.width === width)
      view.recognitionStatusBarHeight = bar.height;
    return { ...view, controls, layout };
  }

  screenshot() {
    return this.session.screenshot();
  }

  async back(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.platform !== 'android') throw new Error('NAVIGATION_BUTTON_REQUIRED');
    if (this.adapter instanceof AndroidAdapter && this.adapter.usingBridge) {
      const current = this.bridgeFrame;
      this.bridgeFrame = undefined;
      if (!current) throw Error('STALE_OBSERVATION');
      return this.adapter.bridgeGesture(current, { kind: 'back' }, signal);
    }
    await this.session.dispatch('back', () => request(this.session.url + '/back', 'POST', {}));
  }

  dismissKeyboard(signal?: AbortSignal) {
    return dismissKeyboard(this.adapter, signal);
  }

  async perform(step: Step, view: View, node?: Control, signal?: AbortSignal, verify?: () => Promise<boolean>) {
    signal?.throwIfAborted();
    if (this.adapter instanceof AndroidAdapter && this.adapter.usingBridge &&
        (step.kind === 'recentApps' || step.kind === 'swipe' || (step.kind === 'tap' && 'point' in step))) {
      if (this.bridgeFrame !== view) throw Error('STALE_OBSERVATION');
      this.bridgeFrame = undefined;
      return this.adapter.bridgeGesture(view, step, signal, verify);
    }
    if (step.kind === 'recentApps') {
      await this.session.recentApps(view, verify);
      return;
    }
    if (this.adapter instanceof AndroidAdapter && step.kind === 'tap') {
      const close = commentCloseTarget(view, step, node);
      if (close) return closeCommentPanel(this.adapter, view, step, close, this.commentOrigin, await this.gestureDisplay(), signal);
    }
    if ('from' in step || 'point' in step) {
      await this.session.touch(step, view, verify);
      return;
    }
    const field = node!;
    const url = this.platform === 'android' && step.kind === 'tap' && field.id && field.role
      ? await androidTapURL(this.session, view, field, step.selector)
      : await this.session.elementURL({
          using: 'xpath', value: nodeXPath(this.platform, view.app, field, step.selector.label),
        });
    signal?.throwIfAborted();
    if (step.kind === 'tap') {
      await this.session.dispatch('tap', () => this.session.click(url), verify);
      return;
    }
    return writeInput(this.adapter, url, view, field, step, signal);
  }

  async move(action: Move, from: Screen, entryKey?: string) {
    if (action === 'openSettings') {
      await this.session.dispatch(action, () => this.adapter.openSettings());
      return;
    }
    const now = await this.observe();
    if (now.page !== from.page || now.marker !== from.marker || now.layoutKey !== from.layoutKey)
      throw new Error('STALE_OBSERVATION');
    if (
      action === 'back' &&
      this.platform === 'android' &&
      ['connected', 'bluetooth', 'preferences'].includes(now.page)
    ) {
      await this.session.dispatch(action, () => request(this.session.url + '/back', 'POST', {}));
      return;
    }
    let locator = action === 'forward' ? now.forward : now.back;
    if (action === 'tap') {
      const entry = now.entries?.find((e) => e.key === entryKey && e.allowed);
      if (!entry) throw new Error('TARGET_OUT_OF_SCOPE');
      locator =
        this.platform === 'ios'
          ? { using: 'accessibility id', value: entry.key }
          : androidTitle(entry.key);
    }
    if (!locator) throw new Error('Unsupported Settings navigation target');
    const url = await this.session.elementURL(locator);
    await this.session.dispatch(action, () => request(url + '/click', 'POST', {}));
  }

  close() {
    return this.session.close();
  }
}
