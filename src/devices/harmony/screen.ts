import { setTimeout as sleep } from 'node:timers/promises';
import { isTransientObservation, reason } from '../../execution/observation.js';
import type { View } from '../../execution/step-model.js';
import type { ScreenDriver, ScreenState } from '../../skills/types.js';

type Probe = (...args: string[]) => Promise<string>;
type Verify = () => Promise<boolean>;

// Require a single current value. Old firmware can omit a field and some
// devices report a separate entry per user. Neither authorizes a gesture.
function single(dump: string, field: RegExp) {
  const rows = [...dump.matchAll(field)];
  return rows.length === 1 ? rows[0][1] : undefined;
}

function focusedWindow(dump: string) {
  const focus = single(dump, /^\s*Focus window:\s*(\d+)\s*$/gm);
  if (!focus) return;
  const rows = dump.split(/\r?\n/).map(line => line.trim().split(/\s+/));
  const active = rows.filter(fields => fields[3] === focus && /^\d+$/.test(fields[1]) && /^\d+$/.test(fields[2]));
  if (active.length !== 1) return;
  const [name, display, pid] = active[0];
  return { id: focus, name, display, pid, rows };
}

function lockHome(view: View, focusId: string) {
  return view.app === 'com.ohos.sceneboard' &&
    view.controls.some(c => c.id === 'MainPageView_Screen_Lock_Home') &&
    view.controls.some(c => c.id === 'ScreenLockRootComponent') &&
    !view.controls.some(c => c.editable || /Alert|Dialog|Sheet/.test(c.role) ||
      (c.role === 'WindowScene' && /^session\d+$/.test(c.id) && c.id !== 'session' + focusId));
}

export class HarmonyScreenProbe {
  constructor(protected readonly shell: Probe) {}

  protected async power(): Promise<ScreenState['power']> {
    const dump = await this.shell('hidumper', '-s', 'PowerManagerService', '-a', '-s').catch(() => '');
    const state = single(dump, /^\s*Current State:\s*(\w+)/gm);
    return state === 'AWAKE' ? 'awake' : state === 'SLEEP' ? 'asleep' : 'unknown';
  }

  private async lockFlags() {
    const dump = await this.shell('hidumper', '-s', 'ScreenlockService', '-a', '-all').catch(() => '');
    return {
      device: single(dump, /^\s*\*\s*deviceLocked\s+(true|false)\b/gm),
      screen: single(dump, /^\s*\*\s*screenLocked\s+(true|false)\b/gm),
    };
  }

  // A system overlay may temporarily hide the lock screen's native controls.
  async isLocked() {
    const flags = await this.lockFlags();
    if (flags.device === 'true' || flags.screen === 'true') return true;
    if (flags.device === 'false' && flags.screen === 'false') return false;
    throw Error('LOCK_STATE_UNAVAILABLE');
  }

  async getLockState(): Promise<ScreenState> {
    const [power, flags] = await Promise.all([this.power(), this.lockFlags()]);
    const lock = flags.device === 'true' ? 'authentication' :
      !flags.device || !flags.screen ? 'unknown' : flags.screen === 'true' ? 'swipe' : 'unlocked';
    return { power, lock };
  }
}

export class HarmonyScreen extends HarmonyScreenProbe implements ScreenDriver {
  constructor(
    shell: Probe,
    private readonly snapshot: () => Promise<View>,
    private readonly powerKey: (verify: Verify) => Promise<void>,
    private readonly swipeUp: (view: View, verify: Verify) => Promise<void>,
  ) { super(shell); }

  private async focus() {
    return focusedWindow(await this.shell('hidumper', '-s', 'WindowManagerService', '-a', '-a').catch(() => ''));
  }

  private async unlockedFocus() {
    const [state, focus] = await Promise.all([this.getLockState(), this.focus()]);
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (state.power === 'asleep' || state.lock === 'swipe') throw Error('DEVICE_LOCKED');
    if (state.power === 'awake' && state.lock === 'unlocked') return focus;
  }

  // SceneBoard owns both the launcher and the lock screen. Its bundle name
  // cannot prove that Home succeeded.
  async desktopFocused() {
    const focus = await this.unlockedFocus();
    if (focus) return /^SCBDesktop\d*$/.test(focus.name);
  }

  async keyboardState() {
    const focus = await this.unlockedFocus();
    if (!focus) return;
    const { rows, display, pid, id } = focus;
    if (!rows.some(row => row.slice(0, 8).join(' ') === 'WindowName DisplayId Pid WinId Type Mode Flag ZOrd')) return;
    // OpenHarmony WindowType: INPUT_METHOD_FLOAT and KEYBOARD_PANEL. A
    // background window (ZOrd -1) can remain in the table after dismissal.
    const panels = rows.filter(row => row[4] === '2105' || row[4] === '2134');
    if (panels.some(row => !/^-?\d+$/.test(row[7]) || (row[1] !== display && Number(row[7]) >= 0))) return;
    return { id, owner: [display, pid, id].join('/'), visible: panels.some(row => Number(row[7]) >= 0) };
  }

  async wakeScreen(signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Power is a toggle. Check again immediately before dispatch and never retry it.
    const power = await this.power();
    signal?.throwIfAborted();
    if (power === 'awake') return;
    if (power !== 'asleep') throw Error('DEVICE_LOCKED');
    await this.powerKey(async () => await this.power() === 'awake');
  }

  async dismissLockScreen(signal?: AbortSignal) {
    const deadline = performance.now() + 2000;
    for (;;) {
      signal?.throwIfAborted();
      // During wake-up a temporary overlay can have focus. Retry reads only.
      const view = await this.snapshot().catch(error => {
        if (!isTransientObservation(reason(error))) throw error;
      });
      signal?.throwIfAborted();
      const [state, focus] = await Promise.all([this.getLockState(), this.focus()]);
      signal?.throwIfAborted();
      if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
      if (state.power !== 'awake') throw Error('DEVICE_LOCKED');
      if (state.lock === 'unlocked') return;
      if (state.lock !== 'swipe') throw Error('DEVICE_LOCKED');
      if (view?.app === 'com.ohos.sceneboard' && view.controls.some(c => c.secret ||
          /password|passcode|pininput|pinpad|patternlock/i.test(c.id))) throw Error('DEVICE_AUTH_REQUIRED');
      if (view && focus && /^SCBScreenLock\d*$/.test(focus.name) && lockHome(view, focus.id)) {
        await this.swipeUp(view, async () => (await this.getLockState()).lock === 'unlocked');
        return;
      }
      if (performance.now() >= deadline) throw Error('DEVICE_LOCKED');
      await sleep(150, undefined, { signal });
    }
  }
}
