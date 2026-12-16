import { verifyForeground } from '../../execution/executor.js';
import type { Control, LaunchStep } from '../types.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { AppiumError, elementKey, request } from '../appium/protocol.js';
import type { AppiumSession, DeviceProbes, WebDriverOptions } from '../appium/session.js';
import { IOSScreen } from './screen.js';

const iosSettings = bluetoothDefinition.apps.ios;

export function iosCapabilities(mode: 'settings' | 'foreground', options: WebDriverOptions) {
  const caps: Record<string, unknown> = { platformName: 'iOS', 'appium:automationName': 'XCUITest' };
  if (mode === 'settings') caps['appium:bundleId'] = iosSettings;
  // Foreground visual taps use positive XCTest hit testing before calibrating an icon.
  else caps['appium:settings'] = { includeHittableInPageSource: true };
  caps['appium:shouldTerminateApp'] = false;
  if (process.env.OMU_IOS_XCCONFIG) caps['appium:xcodeConfigFile'] = process.env.OMU_IOS_XCCONFIG;
  else if (process.env.OMU_IOS_TEAM_ID) {
    caps['appium:xcodeOrgId'] = process.env.OMU_IOS_TEAM_ID;
    caps['appium:xcodeSigningId'] = 'Apple Development';
  }
  caps['appium:updatedWDABundleId'] =
    process.env.OMU_WDA_BUNDLE_ID || 'com.castorworks.openmobileuse.wda';
  const port = options.wdaLocalPort ?? (process.env.OMU_WDA_PORT ? Number(process.env.OMU_WDA_PORT) : undefined);
  if (port !== undefined) caps['appium:wdaLocalPort'] = port;
  if (options.wdaLocalPort !== undefined) caps['appium:wdaRemotePort'] = 8100;
  return caps;
}

export class IOSAdapter {
  readonly screen: IOSScreen;
  readonly settings = iosSettings;
  // XCUITest defaults to user apps only. Request both kinds from the
  // installation proxy, restricting the response to identifiers and names.
  readonly listOptions = {
    applicationType: 'Any',
    returnAttributes: ['CFBundleIdentifier', 'CFBundleDisplayName', 'CFBundleName'],
  };

  constructor(readonly session: AppiumSession, readonly device: DeviceProbes) {
    this.screen = new IOSScreen(() => session.mobile('isLocked'), () => request<string>(session.url + '/source', 'GET'));
  }

  async foregroundApp() {
    return (await this.session.mobile<{ bundleId?: string } | null>('activeAppInfo'))?.bundleId;
  }

  openSettings() {
    return this.session.mobile('activateApp', { bundleId: iosSettings });
  }

  async goHome(signal?: AbortSignal) {
    return this.screen.goHome(this.device.snapshot,
      verify => this.session.dispatch('goHome', () => this.session.mobile('pressButton', { name: 'home' }), verify), signal);
  }

  async launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal) {
    const app = step.app === 'settings' ? iosSettings : step.app;
    if (!(await this.session.mobile<boolean>('isAppInstalled', { bundleId: app })))
      throw new Error('APP_NOT_INSTALLED');
    guard?.(app);
    signal?.throwIfAborted();
    // WDA launches a stopped app and activates an already running one.
    await this.session.dispatch('launch', () => this.session.mobile('launchApp', { bundleId: app }),
      () => verifyForeground(this.device.foregroundApp, app, undefined, signal).then(() => true));
    return app;
  }

  async resolveFocus(controls: Control[]) {
    if (!controls.some(n => n.editable && n.enabled) || controls.some(n => n.secret || (n.editable && n.focused))) return;
    // WDA omits keyboard focus from iOS XML. Resolve its active element against the same tree.
    let active: Record<string, string> | null = null;
    try {
      active = await request(this.session.url + '/element/active', 'GET');
    } catch (e) {
      const noActiveElement =
        e instanceof AppiumError &&
        (e.code === 'no such element' ||
          ((!e.code || e.code === 'unknown error') &&
            /no such element|could not be located|unable to find/i.test(e.message)));
      if (!noActiveElement) throw e;
    }
    if (active?.[elementKey]) {
      const base = this.session.url + '/element/' + encodeURIComponent(active[elementKey]);
      // A wrapper, a secure field and its replacement can occupy the same
      // rectangle. Geometry alone cannot identify the keyboard owner.
      const role = await request<string>(base + '/attribute/type', 'GET');
      if (role === 'XCUIElementTypeSecureTextField') throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
      const rect = await request<Control['bounds']>(base + '/rect', 'GET');
      const hits = controls.filter(
        (n) =>
          n.editable && n.enabled && n.role === role &&
          n.bounds.x === rect.x &&
          n.bounds.y === rect.y &&
          n.bounds.width === rect.width &&
          n.bounds.height === rect.height,
      );
      if (hits.length === 1) hits[0].focused = true;
    }
  }

  async readValue(url: string) {
    const raw = await request<string | null>(url + '/attribute/value', 'GET') ?? '';
    return raw === (await request(url + '/attribute/placeholderValue', 'GET')) ? '' : raw;
  }

  async writeValue(url: string, expected: string, clear: boolean, signal?: AbortSignal) {
    if (clear) {
      await request(url + '/clear', 'POST', {});
      signal?.throwIfAborted();
      if (expected) await this.device.checkLock();
    }
    signal?.throwIfAborted();
    if (expected)
      await request(url + '/value', 'POST', { text: expected, value: Array.from(expected) });
  }

  escape() {
    return this.session.mobile('keys', { keys: ['XCUIKeyboardKeyEscape'] });
  }
}
