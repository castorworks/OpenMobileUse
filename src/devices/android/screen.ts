import type { View } from '../../execution/step-model.js';
import type { ScreenDriver, ScreenState } from '../../skills/types.js';

type Verify = () => Promise<boolean>;
type Probe = (...args: string[]) => Promise<string>;

// Restrict these private, vendor-dependent fields to their own dumpsys
// sections. Unrelated windows and profiles can have their own secure flags.
function fields(lines: string[], heading: string) {
  const values = new Map<string, string>();
  const start = lines.indexOf(heading);
  if (start === -1 || lines.lastIndexOf(heading) !== start) return values;
  for (let i = start + 1; i < lines.length; i++) {
    const pair = /^(\w+)=(.*)$/.exec(lines[i]);
    if (!pair) break;
    if (values.has(pair[1])) {
      values.clear();
      break;
    }
    values.set(pair[1], pair[2]);
  }
  return values;
}

function lockState(policy: string): ScreenState['lock'] {
  const lines = policy.split(/\r?\n/).map(line => line.trim());
  const delegate = fields(lines, 'KeyguardServiceDelegate');
  const monitor = fields(lines, 'KeyguardStateMonitor');
  // During a transition the two reports can disagree. Wait for a fresh
  // observation before confirming a successful dismissal.
  if (delegate.has('showing') && monitor.has('mIsShowing') &&
      delegate.get('showing') !== monitor.get('mIsShowing')) return 'unknown';
  const showing = monitor.get('mIsShowing') ?? delegate.get('showing');
  if (showing === 'false' && monitor.get('mInputRestricted') !== 'true') return 'unlocked';
  if (showing !== 'true') return 'unknown';
  if (delegate.get('secure') === 'true' || monitor.get('mSimSecure') === 'true') return 'authentication';
  // Only a visible, unobscured, explicitly non-secure keyguard is dismissible.
  const user = delegate.get('currentUser');
  if (delegate.get('showing') === 'true' && delegate.get('secure') === 'false' &&
      delegate.get('occluded') === 'false' && monitor.get('mSimSecure') === 'false' &&
      monitor.get('mIsShowing') === 'true' && monitor.get('mInputRestricted') === 'true' &&
      user && /^\d+$/.test(user) && user === monitor.get('mCurrentUserId')) return 'swipe';
  return 'unknown';
}

function swipeOnly(view: View) {
  return view.app === 'com.android.systemui' &&
    view.controls.some(c => /^(?:com\.android\.systemui:id\/)?keyguard_(?:status_view|clock_container|indication_area|bottom_area)$/.test(c.id)) &&
    !view.controls.some(c => c.secret || c.editable || /Alert|Dialog|Sheet/.test(c.role) ||
      /password|passcode|pin_entry|pinentry|pin_view|bouncer|pattern|biometric|sim_pin/i.test(c.id));
}

// The IME may retain its input view after its window closes. Confirm the
// window is hidden before ignoring that view. During transitions neither
// state is certain enough to dismiss the keyboard or rule out an editor.
export function androidKeyboardState(dump: string) {
  const flags = new Map<string, string>();
  for (const [, key, value] of dump.matchAll(/(?:^|\s)(mInputShown|mIsInputViewShown|mDecorViewVisible|mInputViewStarted)=(\S+)/g)) {
    if (flags.has(key) || !['true', 'false'].includes(value)) return;
    flags.set(key, value);
  }
  const shown = flags.get('mInputShown');
  if (shown === undefined) return;
  const view = flags.get('mIsInputViewShown');
  const decor = flags.get('mDecorViewVisible');
  return {
    visible: shown === 'true' && view === 'true' && decor !== 'false',
    hidden: shown === 'false' && flags.get('mInputViewStarted') !== 'true' &&
      (decor === 'false' || (decor === undefined && view !== 'true')),
  };
}

export class AndroidScreenProbe {
  constructor(protected readonly shell: Probe) {}

  protected async power(): Promise<ScreenState['power']> {
    const dump = await this.shell('dumpsys', 'power').catch(() => '');
    const state = /^\s*mWakefulness=(\w+)\s*$/m.exec(dump)?.[1];
    if (state === 'Awake') return 'awake';
    if (state === 'Asleep' || state === 'Dozing') return 'asleep';
    return 'unknown';
  }

  async getLockState(windowDump?: Promise<string>): Promise<ScreenState> {
    // A full WindowManager read often includes both keyguard reports.
    // Keep the dedicated policy probe on builds which omit either section.
    const policy = async () => {
      const dump = await windowDump;
      if (dump && /^\s*KeyguardServiceDelegate\s*$/m.test(dump) && /^\s*KeyguardStateMonitor\s*$/m.test(dump))
        return dump;
      return this.shell('dumpsys', 'window', 'policy').catch(() => '');
    };
    const [power, report] = await Promise.all([this.power(), policy()]);
    return { power, lock: lockState(report) };
  }
}

export class AndroidScreen extends AndroidScreenProbe implements ScreenDriver {
  constructor(
    shell: Probe,
    private readonly snapshot: () => Promise<View>,
    private readonly wake: (verify: Verify) => Promise<void>,
    private readonly swipe: (view: View, verify: Verify) => Promise<void>,
  ) { super(shell); }

  async keyboardShown(): Promise<boolean | undefined> {
    // Appium returns false even when mInputShown was missing. Require an
    // explicit IME manager state and a visible input view before Escape.
    const state = androidKeyboardState(await this.shell('dumpsys', 'input_method'));
    if (state?.visible) return true;
    if (state?.hidden) return false;
  }

  async wakeScreen(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const state = await this.getLockState();
    signal?.throwIfAborted();
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (state.power === 'awake') return;
    if (state.power !== 'asleep') throw Error('DEVICE_LOCKED');
    await this.wake(async () => await this.power() === 'awake');
  }

  async dismissLockScreen(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const view = await this.snapshot();
    const state = await this.getLockState();
    signal?.throwIfAborted();
    if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (state.power !== 'awake') throw Error('DEVICE_LOCKED');
    if (state.lock === 'unlocked') return;
    if (state.lock !== 'swipe' || !swipeOnly(view)) throw Error('DEVICE_LOCKED');
    await this.swipe(view, async () => (await this.getLockState()).lock === 'unlocked');
  }
}
