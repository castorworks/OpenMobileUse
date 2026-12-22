import { verifyForeground } from '../../execution/executor.js';
import { observationFailure, readObservation } from '../../execution/observation.js';
import { hasWrittenValue, screenAvailable } from '../../execution/step-model.js';
import type { Control, LaunchStep, View } from '../types.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { nodeXPath } from '../../perception/layout/native.js';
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

  private async activeURL() {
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
    if (active?.[elementKey]) return this.session.url + '/element/' + encodeURIComponent(active[elementKey]);
  }

  async resolveFocus(controls: Control[]) {
    if (!controls.some(n => n.editable && n.enabled) || controls.some(n => n.secret || (n.editable && n.focused))) return;
    // WDA omits keyboard focus from iOS XML. Resolve its active element against the same tree.
    const base = await this.activeURL();
    if (base) {
      // A wrapper, a secure field and its replacement can occupy the same
      // rectangle. Geometry alone cannot identify the keyboard owner.
      const role = await request<string>(base + '/attribute/type', 'GET');
      if (role === 'XCUIElementTypeSecureTextField')
        throw observationFailure('SENSITIVE_OR_BLOCKED_SCREEN', 'IOS_SECURE_TEXT_FIELD');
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

  clearValue(url: string) {
    return request(url + '/clear', 'POST', {});
  }

  // Clearing a non-empty editor can rebuild it, change focus or trigger autofill.
  // Reacquire only an unambiguous, empty keyboard owner before typing once.
  async clearedEditor(url: string, view: View, field: Control, signal?: AbortSignal) {
    const fresh = await readObservation(this.device.snapshot, signal);
    screenAvailable(fresh);
    const [target, other] = fresh.controls.filter(n => n.editable && n.focused);
    if (!target?.enabled || other || target.id !== field.id || target.role !== field.role ||
        fresh.window !== view.window || !hasWrittenValue(view, fresh, field, undefined, ''))
      throw Error('FIELD_NOT_CLEARED');

    const locator = nodeXPath('ios', fresh.app, target);
    const live = await this.session.elementURL({ using: 'xpath', value: locator });
    // Geometry alone never authorizes typing into a different WDA handle.
    if (live !== url && (!field.id || field.id === field.value || locator !== nodeXPath('ios', view.app, field)))
      throw Error('FIELD_NOT_CLEARED');
    if (await this.readValue(live) !== '' || await this.activeURL() !== live ||
        await this.device.foregroundApp() !== view.app)
      throw Error('FIELD_NOT_CLEARED');
    return live;
  }

  async writeValue(url: string, expected: string) {
    await request(url + '/value', 'POST', { text: expected, value: Array.from(expected) });
  }

  escape() {
    return this.session.mobile('keys', { keys: ['XCUIKeyboardKeyEscape'] });
  }
}
