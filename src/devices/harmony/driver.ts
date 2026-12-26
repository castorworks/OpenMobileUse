import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { verifyForeground } from '../../execution/executor.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hdcToolchain, run } from '../../host/toolchain.js';
import { isTransientObservation, observationSignal, reason } from '../../execution/observation.js';
import { focusedHarmonyWindow, harmonyView } from '../../perception/layout/native.js';
import { HarmonyScreen } from './screen.js';
import {
  hasWrittenValue,
  isAppIdentifier,
  inputValue,
  pointInView,
  retainedEditor,
  screenAvailable,
  visibleCenter,
  type Control,
  type InstalledApp,
  type LaunchStep,
  type Step,
  type View,
} from '../../execution/step-model.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Device, Move, Screen } from '../../features/bluetooth/navigation.js';
import { ActionRejected, type Dispatch } from '../session.js';
import { motionPoints, type Motion } from '../gestures.js';
const bundle = bluetoothDefinition.apps.harmony;
const bluetoothTitle = 'bluetooth_entry.title';
const bluetoothToggle = 'Setting.Fusion.BluetoothSwitchGroup.BluetoothSwitchItem.result';
type Attr = Record<string, string>;
type Node = { attributes: Attr; children: Node[] };
function isLayoutNode(node: Node | null): boolean {
  return (
    !!node &&
    !!node.attributes &&
    typeof node.attributes === 'object' &&
    (node.children == null || (Array.isArray(node.children) && node.children.every(isLayoutNode)))
  );
}
interface HapModule {
  moduleName: string;
  mainElementName?: string;
  mainAbility?: string;
  abilityInfos?: { name: string }[];
}
export function harmonyEntry(output: string, app: string, step: LaunchStep) {
  if (output.startsWith('error: failed to get information')) throw new Error('APP_NOT_INSTALLED');
  const start = output.indexOf('{');
  if (start < 0) throw new Error('BUNDLE_INFO_UNAVAILABLE');
  let info: {
    name: string;
    entryModuleName?: string;
    hapModuleInfos: HapModule[];
  };
  try {
    info = JSON.parse(output.slice(start));
  } catch {
    throw new Error('BUNDLE_INFO_UNAVAILABLE');
  }
  if (info.name !== app || !Array.isArray(info.hapModuleInfos))
    throw new Error('BUNDLE_INFO_UNAVAILABLE');
  const moduleName = step.module ?? (step.ability ? undefined : info.entryModuleName);
  const entries: { module: string; ability: string }[] = [];
  for (const mod of info.hapModuleInfos) {
    if (
      !mod ||
      typeof mod.moduleName !== 'string' ||
      (mod.abilityInfos != null &&
        (!Array.isArray(mod.abilityInfos) || mod.abilityInfos.some((a) => typeof a?.name !== 'string')))
    )
      throw new Error('BUNDLE_INFO_UNAVAILABLE');
    if (moduleName && mod.moduleName !== moduleName) continue;
    const main = mod.mainElementName || mod.mainAbility;
    const name = step.ability ?? main;
    if (!name) continue;
    // Stage bundles can qualify mainElementName while abilityInfos lists the short name.
    const matches = (mod.abilityInfos ?? []).filter(
      (a) => a.name === name || app + '.' + a.name === name,
    );
    const names = matches.length ? matches.map((a) => a.name) : main === name ? [name] : [];
    for (const ability of names) {
      if (!isAppIdentifier(mod.moduleName) || !isAppIdentifier(ability))
        throw new Error('INVALID_HARMONY_ENTRY');
      entries.push({ module: mod.moduleName, ability });
    }
  }
  if (!entries.length) throw new Error('APP_NOT_LAUNCHABLE');
  if (entries.length !== 1) throw new Error('AMBIGUOUS_APP_ENTRY');
  return entries[0];
}
function settingsNodes(node: Node, inherited = '', result: Attr[] = []): Attr[] {
  const owner = node.attributes.bundleName
    ? node.attributes.focused === 'true'
      ? node.attributes.bundleName
      : ''
    : inherited;
  if (owner === bundle) result.push(node.attributes);
  for (const child of node.children || []) settingsNodes(child, owner, result);
  return result;
}
export function classifyHarmony(attrs: Attr[]): Screen {
  if (attrs.some((n) => ['AlertDialog', 'Dialog', 'Sheet'].includes(n.type))) return { page: 'other' };
  const switches = attrs.filter(
    (n) => n.id === bluetoothToggle && n.type === 'Toggle' && n.checkable === 'true',
  );
  if (switches.length === 1 && ['true', 'false'].includes(switches[0].checked))
    return {
      page: 'bluetooth',
      marker: bluetoothToggle,
      bluetooth: switches[0].checked === 'true',
      layoutKey: switches[0].bounds,
    };
  const titles = attrs.filter((n) => n.id === bluetoothTitle);
  if (attrs.filter((n) => n.id === 'wifi_entry.title').length === 1 && titles.length === 1) {
    const rows = attrs.filter((n) => n.id === bluetoothTitle || n.id === 'wifi_entry.title');
    return {
      page: 'home',
      marker: bluetoothTitle,
      entries: rows.map((n) => ({
        key: n.id,
        label: ['星闪和蓝牙', '蓝牙', 'Bluetooth', 'WLAN', '无线局域网', 'Wi-Fi'].includes(n.text)
          ? n.text
          : n.id,
        allowed: n.id === bluetoothTitle,
      })),
      layoutKey: rows.map((n) => n.bounds).join('/'),
    };
  }
  return { page: 'other' };
}
export class Harmony implements Device {
  private readonly hdc = hdcToolchain().executable;
  readonly screen = new HarmonyScreen(
    (...args) => this.shell(...args),
    () => this.snapshot(),
    verify => this.dispatch('wakeScreen', () => this.inject('keyEvent', 'Power'), verify),
    (view, verify) => this.dispatch('dismissLockScreen', this.motion(view, {
      kind: 'swipe', from: { x: 0.5, y: 0.91 }, to: { x: 0.5, y: 0.26 }, duration: 340,
    }), verify),
  );

  constructor(
    readonly id: string,
    private dispatch: Dispatch,
    private readonly execute = run,
  ) {}
  private async shell(...args: string[]) {
    // Only reads inherit an observation deadline. A dispatched write must
    // return its own receipt, and cleanup must survive cancellation.
    const [command, operation] = args;
    const read = command === 'hidumper' || command === 'cat' ||
      (command === 'uitest' && operation === 'dumpLayout') ||
      (command === 'bm' && operation === 'dump') ||
      (command === 'testhelper' && operation === 'help');
    const signal = read ? observationSignal() : undefined;
    signal?.throwIfAborted();
    return this.execute(this.hdc, ['-t', this.id, 'shell', ...args], command === 'rm' ? 2000 : undefined, signal);
  }
  isLocked() {
    return this.screen.isLocked();
  }
  private async layout(): Promise<Node> {
    const signal = observationSignal();
    signal?.throwIfAborted();
    const path = '/data/local/tmp/omu-' + randomUUID() + '.json';
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const out = await this.shell('uitest', 'dumpLayout', '-p', path);
        if (out.includes(path)) {
          const data = await this.shell('cat', path);
          try {
            const root: Node = JSON.parse(data);
            if (isLayoutNode(root)) return root;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        if (attempt === 0) await sleep(120, undefined, { signal });
      }
      throw new Error('HDC_LAYOUT_UNAVAILABLE');
    } finally {
      await this.shell('rm', '-f', path);
    }
  }
  private async nodes() {
    return settingsNodes(await this.layout());
  }
  async observe() {
    return classifyHarmony(await this.nodes());
  }
  async foregroundApp() {
    return focusedHarmonyWindow(await this.layout())?.attributes.bundleName ?? '';
  }
  async listApps(): Promise<InstalledApp[]> {
    // Recent bm builds can resolve all localized labels in one call. Older
    // builds reject -l or simply return the regular, user-grouped bundle list.
    let output = '';
    let rows: unknown;
    try {
      output = await this.shell('bm', 'dump', '-a', '-l');
      if (output.startsWith('[')) rows = JSON.parse(output);
    } catch (error) {
      // Unsupported flags and incomplete JSON can use the plain list. Don't
      // double the wait if the bridge already timed out.
      if (error instanceof Error && 'killed' in error && error.killed) throw error;
    }
    const apps = new Map<string, InstalledApp>();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const id = row?.bundleName;
        if (!isAppIdentifier(id)) continue;
        const name = typeof row.label === 'string' && row.label.trim();
        apps.set(id, name ? { id, name } : { id });
      }
    }
    if (!apps.size) {
      const plain = /^ID: \d+:/m.test(output) ? output : await this.shell('bm', 'dump', '-a');
      for (const line of plain.split('\n')) {
        const id = line.trim();
        if (id.includes('.') && isAppIdentifier(id)) apps.set(id, { id });
      }
    }
    if (!apps.size) throw Error('APP_LIST_UNAVAILABLE');
    return [...apps.values()];
  }
  async launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal) {
    if (!isAppIdentifier(step.app)) throw new Error('INVALID_APP_ID');
    const app = step.app === 'settings' ? bundle : step.app;
    const entry = harmonyEntry(await this.shell('bm', 'dump', '-n', app), app, step);
    guard?.(app);
    signal?.throwIfAborted();
    await this.dispatch('launch', async () => {
      const response = await this.shell(
        'aa',
        'start',
        '-b',
        app,
        '-m',
        entry.module,
        '-a',
        entry.ability,
      );
      if (/^error:|^failed to start ability/im.test(response)) throw new ActionRejected('APP_LAUNCH_REJECTED');
      if (!response.includes('start ability successfully')) throw new Error('LAUNCH_REPLY_UNAVAILABLE');
    }, () => verifyForeground(() => this.foregroundApp(), app, undefined, signal).then(() => true));
    return app;
  }
  async snapshot() {
    const layout = await this.layout();
    const display = await this.shell('hidumper', '-s', 'DisplayManagerService', '-a', '-a');
    const match = /^\s*ScreenRotation:\s*(0|1|2|3|90|180|270)\s*$/m.exec(display);
    if (!match) throw new Error('DISPLAY_ROTATION_UNAVAILABLE');
    const raw = Number(match[1]);
    return harmonyView(layout, raw <= 3 ? raw * 90 : raw);
  }
  settingsScreen(view: View): Screen {
    return view.app === bundle
      ? classifyHarmony(settingsNodes(view.layout as Node))
      : { page: 'other' };
  }
  async screenshot(signal = observationSignal()) {
    signal?.throwIfAborted();
    const path = '/data/local/tmp/omu-' + randomUUID() + '.png';
    const dir = await mkdtemp(join(tmpdir(), 'omu-capture-'));
    try {
      const out = await this.execute(this.hdc, ['-t', this.id, 'shell', 'uitest', 'screenCap', '-p', path], 12000, signal);
      signal?.throwIfAborted();
      if (!out.includes(path)) throw new Error('SCREENSHOT_UNAVAILABLE');
      const local = join(dir, 'screen.png');
      await this.execute(this.hdc, ['-t', this.id, 'file', 'recv', path, local], 12000, signal);
      try {
        return await readFile(local, { signal });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error('SCREENSHOT_UNAVAILABLE');
        throw error;
      }
    } finally {
      try {
        // Removing our own temporary screenshot must outlive a cancelled preview.
        await this.shell('rm', '-f', path);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
  private async inject(...args: string[]) {
    if (!(await this.shell('uitest', 'uiInput', ...args)).includes('No Error'))
      throw new Error('HDC_INPUT_FAILED');
  }
  async back() {
    await this.dispatch('back', () => this.inject('keyEvent', 'Back'));
  }
  async dismissKeyboard(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const help = await this.shell('testhelper', 'help').catch(() => '');
    signal?.throwIfAborted();
    if (!/^\s*hide-keyboard\b/m.test(help)) throw Error('KEYBOARD_UNAVAILABLE');
    const view = await this.snapshot();
    signal?.throwIfAborted();
    screenAvailable(view);
    const keyboard = await this.screen.keyboardState();
    signal?.throwIfAborted();
    if (!keyboard) throw Error('KEYBOARD_UNAVAILABLE');
    if (!keyboard.visible) return;
    const windowId = /^(\d+)\//.exec(view.window)?.[1];
    if (windowId && windowId !== keyboard.id) throw Error('STALE_OBSERVATION');
    if (!view.controls.some(c => c.focused && c.editable && c.enabled)) throw Error('KEYBOARD_UNAVAILABLE');
    let confirmed = false;
    const verify = async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await sleep(150, undefined, { signal });
        signal?.throwIfAborted();
        const next = await this.screen.keyboardState();
        signal?.throwIfAborted();
        if (next && next.owner !== keyboard.owner) break;
        if (next && !next.visible) {
          confirmed = true;
          return true;
        }
      }
      return false;
    };
    // HarmonyOS 7+ provides a dedicated, non-navigating command. Never
    // substitute Back, even when the keyboard disappears before dispatch.
    await this.dispatch('dismissKeyboard', async () => {
      const reply = await this.shell('testhelper', 'hide-keyboard');
      if (/^Error: (?:Operation is not supported|Service is not available)/.test(reply))
        throw new ActionRejected('KEYBOARD_UNAVAILABLE');
      if (reply !== 'Keyboard hidden successfully.' && reply !== 'Error: No active input method keyboard.')
        throw Error('KEYBOARD_DISMISS_UNVERIFIED');
    }, verify);
    if (!confirmed && !await verify()) throw Error('KEYBOARD_DISMISS_UNVERIFIED');
  }
  async goHome(signal?: AbortSignal) {
    const desktop = 'com.ohos.sceneboard';
    signal?.throwIfAborted();
    const atHome = await this.screen.desktopFocused();
    signal?.throwIfAborted();
    if (atHome === undefined) throw Error('HOME_UNAVAILABLE');
    if (atHome) return desktop;
    let confirmed = false;
    const verify = async () => {
      await verifyForeground(async () => await this.screen.desktopFocused() ? desktop : '', desktop, 4000, signal);
      confirmed = true;
      return true;
    };
    await this.dispatch('goHome', () => this.inject('keyEvent', 'Home'), verify);
    if (!confirmed) await verify();
    return desktop;
  }
  private motion(view: View, step: Motion) {
    const { from: a, to: b } = motionPoints(view, step);
    const speed = Math.min(
      40000,
      Math.max(200, Math.round((1000 * Math.hypot(b.x - a.x, b.y - a.y)) / step.duration)),
    );
    return () => this.inject(step.kind, String(a.x), String(a.y), String(b.x), String(b.y), String(speed));
  }
  async perform(step: Step, view: View, node?: Control, signal?: AbortSignal, verify?: () => Promise<boolean>) {
    signal?.throwIfAborted();
    if (step.kind === 'recentApps') {
      // HarmonyOS KEYCODE_VIRTUAL_MULTITASK.
      await this.dispatch(step.kind, () => this.inject('keyEvent', '2210'), verify);
      return;
    }
    if ('from' in step) {
      await this.dispatch(step.kind, this.motion(view, step), verify);
      return;
    }
    const at = 'point' in step ? pointInView(view, step.point) : visibleCenter(view, node!.bounds);
    if (step.kind === 'longPress' || step.kind === 'doubleTap') {
      // uiInput owns the press duration and double-click interval.
      const command = step.kind === 'longPress' ? 'longClick' : 'doubleClick';
      await this.dispatch(step.kind, () => this.inject(command, String(at.x), String(at.y)), verify);
      return;
    }
    const tap = () => this.inject('click', String(at.x), String(at.y));
    if (step.kind === 'tap') {
      await this.dispatch('tap', tap, verify);
      return;
    }
    const field = node!;
    let original = { view, field };
    type InputCheck = 'FIELD_NOT_CLEARED' | 'INPUT_NOT_VERIFIED';
    const checkValue = async (expected: string | undefined, failure?: InputCheck) => {
      let current: View;
      try {
        current = await this.snapshot();
      } catch (e) {
        const code = reason(e);
        if (code === 'FOREGROUND_WINDOW_AMBIGUOUS') return 'INPUT_FOCUS_UNCONFIRMED';
        if (isTransientObservation(code)) return code;
        throw e;
      }
      if (failure === 'INPUT_NOT_VERIFIED') {
        if (
          expected !== undefined &&
          hasWrittenValue(original.view, current, original.field, step.selector.label, expected)
        )
          return;
        return 'INPUT_NOT_VERIFIED';
      }
      screenAvailable(current);
      if (current.app !== view.app || current.window !== view.window) return 'INPUT_TARGET_CHANGED';
      // Backspace may refresh the view ID before we send any new text. The
      // keyboard must still belong to the same, now empty, native editor.
      if (failure === 'FIELD_NOT_CLEARED' && original.view.focusedEditorIdentity)
        return retainedEditor(original.view, current, original.field)?.value === '' ? undefined : 'INPUT_TARGET_CHANGED';
      const hits = current.controls.filter(
        (n) =>
          n.editable && !n.secret && n.role === field.role && (field.id ? n.id === field.id : n.focused),
      );
      if (hits.length !== 1 || !hits[0].enabled || !hits[0].focused) return 'INPUT_FOCUS_UNCONFIRMED';
      const label = step.selector.label;
      if (!field.id && !label) {
        const a = field.bounds, b = hits[0].bounds;
        if (hits[0].id || a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height)
          return 'INPUT_TARGET_CHANGED';
      }
      if (!field.id && label && label !== field.value && !hits[0].labels.includes(label))
        return 'INPUT_TARGET_CHANGED';
      if (hits[0].value !== expected) return 'INPUT_TARGET_CHANGED';
      // A focus tap can establish the native identity for the first time.
      // Rebinding is never allowed before the first keystroke.
      if (!failure && view.focusedEditorIdentity && !retainedEditor(view, current, field))
        return 'INPUT_TARGET_CHANGED';
      if (!failure && !field.focused && field.id && current.focusedEditorIdentity)
        original = { view: current, field: hits[0] };
    };
    const confirmValue = async (value: string | undefined, failure?: InputCheck) => {
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted();
        const issue = await checkValue(value, failure);
        signal?.throwIfAborted();
        if (!issue) return;
        if (attempt === 3) throw new Error(failure ?? issue);
        await sleep(120, undefined, { signal });
      }
    };
    // Journal the focus tap independently. A rejected precondition has not edited the field.
    if (!field.focused) await this.dispatch('tap', tap);
    await confirmValue(field.value);
    let confirmed = false, textAttempted = false;
    const confirmWritten = async () => {
      // An autofill during the clear phase cannot acknowledge an unsent write.
      if (step.text && !textAttempted) return false;
      await confirmValue(inputValue(field.value ?? '', step), 'INPUT_NOT_VERIFIED');
      confirmed = true;
      return true;
    };
    await this.dispatch('input', async () => {
      if (!step.replace && field.value) await this.inject('keyEvent', '2072', '2082'); // Ctrl+End
      if (step.replace && field.value) {
        await this.inject('keyEvent', '2072', '2017'); // Ctrl+A
        signal?.throwIfAborted();
        await this.inject('keyEvent', '2055'); // Backspace
        await confirmValue('', 'FIELD_NOT_CLEARED');
      }
      if (step.text) {
        signal?.throwIfAborted();
        try {
          // hdc re-quotes separate argv items. Pass ONE remote command with one POSIX-quoted literal.
          const literal = "'" + step.text.replaceAll("'", "'\\''") + "'";
          textAttempted = true;
          const out = await this.shell('uitest uiInput text ' + literal);
          if (!out.includes('No Error')) throw new Error();
        } catch {
          throw new Error('TEXT_DRIVER_ERROR');
        }
      }
    }, confirmWritten);
    if (!confirmed) await confirmWritten();
  }
  async move(action: Move, from: Screen, entryKey?: string) {
    if (action === 'openSettings') {
      await this.dispatch(action, async () => {
        const out = await this.shell('aa', 'start', '-b', bundle, '-a', bundle + '.MainAbility');
        if (!out.includes('successfully')) throw new Error('HDC failed to open Settings');
      });
      return;
    }
    const attrs = await this.nodes();
    const current = classifyHarmony(attrs);
    if (current.page !== from.page || current.layoutKey !== from.layoutKey)
      throw new Error('STALE_OBSERVATION');
    let args: string[];
    if (action === 'back' && from.page === 'bluetooth') {
      args = ['keyEvent', 'Back'];
    } else if ((action === 'forward' || action === 'tap') && from.page === 'home') {
      const key = action === 'forward' ? bluetoothTitle : entryKey;
      if (!current.entries?.some((e) => e.allowed && e.key === key))
        throw new Error('TARGET_OUT_OF_SCOPE');
      const title = attrs.find((n) => n.id === key)!;
      const box = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(title.bounds);
      if (!box || +box[3] <= +box[1] || +box[4] <= +box[2])
        throw new Error('ELEMENT_OUTSIDE_SCREEN');
      const [left, top, right, bottom] = box.slice(1).map(Number);
      args = ['click', String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2))];
    } else throw new Error('Unsupported Harmony navigation action');
    await this.dispatch(action, async () => {
      if (!(await this.shell('uitest', 'uiInput', ...args)).includes('No Error'))
        throw new Error('HDC navigation failed');
    });
  }
  async close() {}
}
