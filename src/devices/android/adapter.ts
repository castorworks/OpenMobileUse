import { isDecisionGesture, verifyForeground } from '../../execution/executor.js';
import { observationSignal } from '../../execution/observation.js';
import { checkVisualTarget, isAppIdentifier, pointInView, screenAvailable, type LaunchStep, type Step, type View } from '../../execution/step-model.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { adbPath, run } from '../../host/toolchain.js';
import { request } from '../appium/protocol.js';
import type { AppiumSession, DeviceProbes, WebDriverOptions } from '../appium/session.js';
import { ActionRejected } from '../session.js';
import { motionPoints } from '../gestures.js';
import { AndroidScreen } from './screen.js';
import { checkVisualWindow } from './visual-safety.js';

// A timed-out source command can keep UiAutomator2's command queue blocked.
// Cross-check ActivityManager and the focused primary display instead of
// letting a later verification wait behind that same request.
function bridgeWindow(displays: string, activities: string, expected?: View, allowNewActivity = false) {
  const primary = displays.split(/(?=^[ \t]*Display: mDisplayId=)/m)
    .filter(section => /^[ \t]*Display: mDisplayId=0\b/.test(section));
  if (primary.length !== 1) throw Error('FOREGROUND_WINDOW_AMBIGUOUS');
  const focused = [...primary[0].matchAll(/^[ \t]*mCurrentFocus=(Window\{[\da-f]+ (u\d+) ([\w.]+)\/([\w.$]+)\})\s*$/gmi)];
  const resumed = [...activities.matchAll(/^[ \t]*(?:mResumedActivity:|topResumedActivity=)\s*ActivityRecord\{[\da-f]+ (u\d+) ([\w.]+)\/([\w.$]+)(?=\s|\})/gmi)];
  if (focused.length !== 1 || resumed.length !== 1) throw Error('FOREGROUND_WINDOW_AMBIGUOUS');
  const [, identity, user, app, activity] = focused[0];
  const full = (name: string) => name.startsWith('.') ? app + name : name;
  if (resumed[0][1] !== user || resumed[0][2] !== app || full(resumed[0][3]) !== full(activity))
    throw Error('STALE_OBSERVATION: ANDROID_RESUMED_ACTIVITY_CHANGED');
  if (expected) {
    const frames = [...primary[0].matchAll(/^\s*DisplayFrames\s+w=(\d+)\s+h=(\d+)\s+r=(?:ROTATION_)?(\d+)\b/gm)];
    // Only a new observation can follow an activity transition. Never bind
    // an outstanding gesture to a different user, app or window instance.
    const changed = full(expected.window) !== full(activity);
    const transition = allowNewActivity && changed && expected.windowIdentity?.split(' ')[1] === user;
    if (expected.app !== app || (!transition && (expected.windowIdentity !== identity || changed)))
      throw Error('STALE_OBSERVATION: ANDROID_VISUAL_WINDOW_CHANGED');
    if (frames.length !== 1) throw Error('DISPLAY_GEOMETRY_UNAVAILABLE');
    const [, width, height, angle] = frames[0].map(Number);
    if (width !== expected.width || height !== expected.height ||
        (angle < 4 ? angle * 90 : angle) !== expected.rotation)
      throw Error('STALE_OBSERVATION: ANDROID_VISUAL_DISPLAY_CHANGED');
  }
  const window = expected && full(expected.window) === full(activity) ? expected.window : activity;
  return { app, window, windowIdentity: identity };
}

export function bridgeForeground(displays: string, activities: string, expected?: View) {
  return bridgeWindow(displays, activities, expected).app;
}

type BridgeGesture = { kind: 'back' } | Extract<Step, { kind: 'swipe' | 'recentApps' } | { kind: 'tap'; point: unknown }>;

// Build the same bounded, display-relative arguments for live input and
// verified automation. The caller owns authorization and dispatch.
export function androidInputArgs(step: BridgeGesture | Extract<Step, { kind: 'longPress' }>, view?: View) {
  if (step.kind === 'back') return ['keyevent', 'KEYCODE_BACK'];
  if (step.kind === 'recentApps') return ['keyevent', 'KEYCODE_APP_SWITCH'];
  if (!view) throw Error('DISPLAY_GEOMETRY_UNAVAILABLE');
  const points = step.kind === 'swipe' ? [step.from, step.to] : [step.point];
  if (points.some(p => ![p.x, p.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)))
    throw Error('COORDINATE_OUT_OF_RANGE');
  if (step.kind === 'tap') {
    const { x, y } = pointInView(view, step.point);
    return ['tap', String(x), String(y)];
  }
  if (!Number.isInteger(step.duration) || step.duration < 1 || step.duration > 10_000) throw Error('INVALID_SWIPE');
  const { from, to = from } = step.kind === 'longPress' ? { from: pointInView(view, step.point) } : motionPoints(view, step);
  return ['swipe', String(from.x), String(from.y), String(to.x), String(to.y), String(step.duration)];
}

export function androidCapabilities(options: WebDriverOptions, legacyIdleTimeoutMs?: number) {
  const caps: Record<string, unknown> = {
    platformName: 'Android',
    'appium:automationName': 'UiAutomator2',
    // UiAutomator2 otherwise attempts to unlock the phone during session setup.
    'appium:skipUnlock': true,
    // Custom editors may expose ACTION_SET_TEXT without the EditText class.
    'appium:settings[includeA11yActionsInPageSource]': true,
  };
  const idleTimeout = options.waitForIdleTimeoutMs ?? legacyIdleTimeoutMs;
  if (idleTimeout !== undefined) caps['appium:settings[waitForIdleTimeout]'] = idleTimeout;
  if (options.systemPort !== undefined) caps['appium:systemPort'] = options.systemPort;
  return caps;
}

// PackageManager exposes literal labels on some builds. A resource ID or
// an activity class is not a display name. Ignore conflicting launcher rows.
function launcherLabels(dump: string) {
  const labels = new Map<string, string>();
  for (const entry of dump.split(/^[ \t]*Activity #\d+:[ \t]*\r?$/m).slice(1)) {
    const packages = new Set([...entry.matchAll(/^[ \t]*packageName=(\S+)/gm)].map(m => m[1]));
    const [id] = packages;
    if (packages.size !== 1 || !isAppIdentifier(id)) continue;
    const candidates = entry.matchAll(/^[ \t]*(?:labelRes=\S+[ \t]+)?nonLocalizedLabel=([^\r\n]*?)(?=[ \t]+(?:icon|banner|logo)=|\r?$)/gm);
    for (const match of candidates) {
      const label = match[1].trim();
      if (!label || label === 'null' || label.length > 100 || /^@|^0x[\da-f]+$/i.test(label)) continue;
      labels.set(id, labels.has(id) && labels.get(id) !== label ? '' : label);
      break;
    }
  }
  return labels;
}

export class AndroidAdapter {
  private readonly adb = adbPath();
  private labelCache?: { user: string; locale: string; expires: number; labels: Map<string, string> };
  readonly screen: AndroidScreen;
  readonly settings = bluetoothDefinition.apps.android;

  constructor(
    readonly session: AppiumSession,
    readonly device: DeviceProbes,
    screenShell: (...args: string[]) => Promise<string>,
  ) {
    this.screen = new AndroidScreen(
      screenShell,
      device.snapshot,
      verify => session.dispatch('wakeScreen', () => screenShell('input', 'keyevent', 'KEYCODE_WAKEUP'), verify),
      (view, verify) => session.touch({
        kind: 'swipe', from: { x: 0.5, y: 0.9 }, to: { x: 0.5, y: 0.25 }, duration: 350,
      }, view, verify, 'dismissLockScreen'),
    );
  }

  shell(args: string[], timeout?: number) {
    const read = args[0] === 'dumpsys' || (args[0] === 'am' && args[1] === 'get-current-user') ||
      (args[0] === 'settings' && args[3] === 'get') ||
      (args[0] === 'cmd' && args[1] === 'package' && args[2] === 'query-activities');
    return run(this.adb, ['-s', this.session.id, 'shell', ...args], timeout,
      read ? observationSignal() : undefined);
  }

  async currentUser() {
    // Some Android builds return an empty package list for the 'current' alias.
    const id = await this.shell(['am', 'get-current-user'], 4000).catch(() => '');
    return /^\d+$/.test(id) ? id : 'current';
  }

  async launcherNames(user: string) {
    const locale = await this.shell(['settings', '--user', user, 'get', 'system', 'system_locales'], 1000).catch(() => '');
    observationSignal()?.throwIfAborted();
    const cached = this.labelCache;
    if (cached && cached.user === user && cached.locale === locale && cached.expires > performance.now())
      return cached.labels;
    const dump = await this.shell(['cmd', 'package', 'query-activities', '--user', user,
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER'], 3000).catch(() => '');
    observationSignal()?.throwIfAborted();
    const labels = launcherLabels(dump);
    // Bound the cache to this driver, user and language. Never reuse an
    // unresolved profile or a transiently unavailable list.
    if (labels.size && user !== 'current' && /^[\w,-]+$/.test(locale) && locale !== 'null')
      this.labelCache = { user, locale, labels, expires: performance.now() + 15_000 };
    return labels;
  }

  // This is a transport hint only. Each observation must independently
  // verify its focused window, current activity and full display geometry.
  private bridged?: View;
  get usingBridge() { return !!this.bridged; }
  clearBridge() { this.bridged = undefined; }

  // The activity reported before a long /source may have been a splash
  // screen. This is only a candidate for a new capture, never a gesture.
  async windowAfterTimeout(previous: View) {
    const [displays, activities] = await this.bridgeReports();
    const current = bridgeWindow(displays, activities);
    if (current.app !== previous.app) throw Error('STALE_OBSERVATION: ANDROID_VISUAL_FOCUS_CHANGED');
    return { ...previous, ...current };
  }

  async recheckBridgeWindow() {
    const last = this.bridged;
    if (!last) return;
    try {
      const [displays, activities] = await this.bridgeReports();
      const current = bridgeWindow(displays, activities, last, true);
      return { ...last, ...current, controls: [], layout: null };
    } catch (error) {
      // Activity transitions can briefly report no focus or disagree about
      // the resumed activity. Retry the reports, never reuse the old frame.
      if (!(error instanceof Error && (error.message === 'FOREGROUND_WINDOW_AMBIGUOUS' ||
          error.message === 'STALE_OBSERVATION: ANDROID_RESUMED_ACTIVITY_CHANGED')))
        this.clearBridge();
      throw error;
    }
  }

  private bridgeReports() {
    return Promise.all([
      this.shell(['dumpsys', 'window', 'displays'], 4000),
      this.shell(['dumpsys', 'activity', 'activities'], 4000),
    ]);
  }

  async checkBridgeForeground(expected?: View) {
    const [displays, activities] = await this.bridgeReports();
    const app = bridgeForeground(displays, activities, expected);
    if (expected) this.bridged = { ...expected, controls: [], layout: null };
    return app;
  }

  async bridgeGesture(view: View, step: BridgeGesture, signal?: AbortSignal, verify?: () => Promise<boolean>) {
    signal?.throwIfAborted();
    if (!view.visualFallback || !view.windowIdentity || this.bridged?.windowIdentity !== view.windowIdentity)
      throw Error('STALE_OBSERVATION');
    screenAvailable(view);
    // A live decision has already checked the display bounds. Only its
    // exact frame and gesture may target a playing video in this call.
    if (!isDecisionGesture(view, step)) checkVisualTarget(view, step);
    const args = androidInputArgs(step, view);
    const [safety, [displays, activities]] = await Promise.all([
      checkVisualWindow(this, view.app, view.window, view), this.bridgeReports(),
    ]);
    signal?.throwIfAborted();
    bridgeForeground(displays, activities, view);
    if (safety.identity !== view.windowIdentity || safety.statusBarHeight !== view.visualStatusBarHeight ||
        safety.editorInactive !== view.visualEditorInactive) throw Error('STALE_OBSERVATION');
    // Choose one transport before dispatch. A lost shell response must go
    // through the normal receipt verifier, never a second WebDriver write.
    await this.session.dispatch(step.kind, async () => {
      if (await this.shell(['input', ...args])) throw Error('ANDROID_INPUT_UNCONFIRMED');
    }, verify);
  }

  foregroundApp() {
    if (this.bridged) return this.checkBridgeForeground();
    return this.session.mobile<string>('getCurrentPackage');
  }

  async openSettings() {
    await this.shell(['am', 'start', '-W', '-a', 'android.settings.SETTINGS']);
  }

  private async resolveAndroidActivity(intent: string[]) {
    const resolved = await this.shell(['cmd', 'package', 'resolve-activity', '--brief', '--user', 'current', ...intent]);
    return resolved.split(/\r?\n/).at(-1) ?? '';
  }

  async goHome(signal?: AbortSignal) {
    const component = await this.resolveAndroidActivity([
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME',
    ]);
    const [app, activity] = component.split('/');
    if (!isAppIdentifier(app) || !activity || app === 'android') throw new Error('HOME_UNAVAILABLE');
    signal?.throwIfAborted();
    await this.session.dispatch('goHome',
      () => this.shell(['input', 'keyevent', 'KEYCODE_HOME']),
      () => verifyForeground(this.device.foregroundApp, app, undefined, signal).then(() => true),
    );
    return app;
  }

  async launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal) {
    const shell = (...args: string[]) => this.shell(args);
    const settings = step.app === 'settings';
    const intent = settings
      ? ['-a', 'android.settings.SETTINGS']
      : ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', step.app];
    const component = await this.resolveAndroidActivity(intent);
    const [app, activity] = component.split('/');
    if (!isAppIdentifier(app) || !activity || (settings ? app === 'android' : app !== step.app)) {
      if (!settings) {
        const packages = await shell('pm', 'list', 'packages', '--user', await this.currentUser(), step.app);
        if (!packages.split(/\r?\n/).includes('package:' + step.app))
          throw new Error('APP_NOT_INSTALLED');
      }
      throw new Error('APP_NOT_LAUNCHABLE');
    }
    guard?.(app);
    signal?.throwIfAborted();
    await this.session.dispatch('launch', async () => {
      const response = await shell(
        'am',
        'start',
        '-W',
        '--user',
        'current',
        ...intent,
        ...(settings ? ['-p', app] : ['-n', component]),
      ).catch((error: { code?: number; stdout?: string; stderr?: string }) => {
        const output = (error.stdout ?? '') + '\n' + (error.stderr ?? '');
        if (typeof error.code === 'number' &&
          /^(?:Error type 3\b|Error: Activity not started, (?:unable to resolve Intent|you do not have permission)\b)/m.test(output))
          throw new ActionRejected('APP_LAUNCH_REJECTED');
        throw error;
      });
      if (/^Error:/m.test(response)) throw new ActionRejected('APP_LAUNCH_REJECTED');
      if (!/^Status:\s*ok\s*$/m.test(response)) throw new Error('LAUNCH_REPLY_UNAVAILABLE');
    }, () => verifyForeground(this.device.foregroundApp, app, undefined, signal).then(() => true));
    return app;
  }

  async readValue(url: string) {
    const raw = await request<string | null>(url + '/attribute/text', 'GET') ?? '';
    return raw && (await request(url + '/attribute/showing-hint', 'GET')) === 'true' ? '' : raw;
  }

  async writeValue(url: string, expected: string) {
    await this.session.mobile('replaceElementValue', {
      elementId: url.slice(url.lastIndexOf('/') + 1),
      text: expected,
    });
  }

  escape() {
    return this.session.mobile('pressKey', { keycode: 111 });
  }
}
