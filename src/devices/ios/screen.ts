import { verifyForeground } from '../../execution/executor.js';
import { parseXmlLayout } from '../../perception/layout/native.js';
import { screenAvailable, type View } from '../../execution/step-model.js';
import type { ScreenDriver, ScreenState } from '../../skills/types.js';

const springboard = 'com.apple.springboard';

export class IOSScreen implements ScreenDriver {
  constructor(private readonly locked: () => Promise<unknown>, private readonly source: () => Promise<string>) {}

  async getLockState(): Promise<ScreenState> {
    // WDA only reports a lock bit. It cannot attest to a swipe-only lock.
    const locked = await this.locked().catch(() => undefined);
    return { power: 'unknown', lock: locked === true ? 'authentication' : locked === false ? 'unlocked' : 'unknown' };
  }

  async keyboardShown(): Promise<boolean | undefined> {
    // XCUITest's keyboard query also returns false on lookup errors. Check
    // against a fresh native hierarchy before treating absence as success.
    const doc = parseXmlLayout(await this.source());
    const nodes = Array.from(doc.getElementsByTagName('*'));
    const visible = nodes.filter(n => n.getAttribute('visible') === 'true');
    if (!visible.some(n => n.getAttribute('type') === 'XCUIElementTypeApplication')) return;
    if (visible.some(n => /^XCUIElementType(Alert|Sheet|SecureTextField)$/.test(n.getAttribute('type') ?? ''))) return;
    const keyboards = nodes.filter(n => n.getAttribute('type') === 'XCUIElementTypeKeyboard');
    if (keyboards.some(n => n.getAttribute('visible') === 'true')) return true;
    if (keyboards.every(n => n.getAttribute('visible') === 'false')) return false;
  }

  async goHome(
    snapshot: () => Promise<View>,
    press: (verify: () => Promise<boolean>) => Promise<void>,
    signal?: AbortSignal,
  ) {
    const requireUnlocked = async () => {
      signal?.throwIfAborted();
      const { lock } = await this.getLockState();
      signal?.throwIfAborted();
      if (lock !== 'unlocked') throw Error('DEVICE_LOCKED');
    };
    await requireUnlocked();
    // SpringBoard also hosts the lock screen and system overlays. Require
    // actual homescreen icons in two fresh, unlocked observations.
    let verified = false;
    const confirm = async () => {
      await verifyForeground(async () => {
        const view = await snapshot();
        await requireUnlocked();
        if (view.app !== springboard) return '';
        screenAvailable(view);
        return view.controls.some(c => c.role === 'XCUIElementTypeIcon' && c.enabled) ? springboard : '';
      }, springboard, 3000, signal);
      verified = true;
      return true;
    };
    await press(confirm);
    if (!verified) await confirm();
    return springboard;
  }
}
