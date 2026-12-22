import { verifyForeground } from '../../execution/executor.js';
import { observationSignal } from '../../execution/observation.js';
import { isAppIdentifier, type LaunchStep } from '../../execution/step-model.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { adbPath, run } from '../../host/toolchain.js';
import { request } from '../appium/protocol.js';
import type { AppiumSession, DeviceProbes, WebDriverOptions } from '../appium/session.js';
import { ActionRejected } from '../session.js';
import { AndroidScreen } from './screen.js';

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

export class AndroidAdapter {
  private readonly adb = adbPath();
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
    return run(this.adb, ['-s', this.session.id, 'shell', ...args], timeout,
      args[0] === 'dumpsys' ? observationSignal() : undefined);
  }

  async currentUser() {
    // Some Android builds return an empty package list for the 'current' alias.
    const id = await this.shell(['am', 'get-current-user'], 4000).catch(() => '');
    return /^\d+$/.test(id) ? id : 'current';
  }

  foregroundApp() {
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
