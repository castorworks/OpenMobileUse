import type { Control, Platform, StepDevice, View } from '../../devices/types.js';
import { isAppIdentifier } from '../../execution/step-model.js';
import { appLookup, appNameMatches } from '../../skills/application.js';

type Launch = { name: string; app: string };
const key = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// Only the host may bind a requested display name to a bundle. Neither a
// search header nor an in-app label can establish which app produced it.
export class CollectionApp {
  private lookup?: Promise<string[]>;
  private desktop?: string;
  private tappedHome?: string;
  private ambiguous = false;
  private id?: string;

  constructor(readonly name: string, private readonly platform: Platform) {
    if (name.includes('.') && isAppIdentifier(name)) this.id = name;
  }

  snapshot() {
    if (this.id) return { name: this.name, app: this.id };
  }

  restore(saved: Launch | undefined, app: string) {
    if (!saved || saved.name !== this.name || saved.app !== app ||
        !isAppIdentifier(app) || (this.id && this.id !== app)) return false;
    this.id = app;
    return true;
  }

  observe(view: View, launch?: Launch) {
    if (this.id) return this.id === view.app;
    if (!isAppIdentifier(view.app) || this.ambiguous) return false;
    const exact = (s: string) => key(s) === key(this.name);
    const apps = this.platform === 'ios'
      ? view.controls.filter(c => c.role === 'XCUIElementTypeApplication' && !c.secret) : [];
    if (appNameMatches(this.platform, view.app, this.name) ||
      (launch?.app === view.app && exact(launch.name)) ||
      (apps.length === 1 && apps[0].labels.some(exact))) {
      this.id = view.app;
      return true;
    }
    return false;
  }

  moved(view: View, action: string, target?: Control, home?: string) {
    this.tappedHome = undefined;
    // Home can be followed by swipes through several launcher pages.
    const desktop = home ?? this.desktop;
    this.desktop = action === 'home' ? home : action === 'swipe' && desktop === view.app ? desktop : undefined;
    if (this.id || action !== 'tap' || desktop !== view.app || !target || !target.enabled ||
        target.editable || target.secret || !view.controls.includes(target)) return;
    const matches = view.controls.filter(c => !c.editable && !c.secret &&
      c.labels.some(label => key(label) === key(this.name)));
    if (matches.length === 1 && matches[0] === target) this.tappedHome = desktop;
  }

  async check(view: View, device: StepDevice, signal: AbortSignal, launch?: Launch) {
    const home = this.tappedHome;
    this.tappedHome = undefined;
    if (this.observe(view, launch)) return true;
    if (this.id || this.ambiguous || !isAppIdentifier(view.app)) return false;
    this.lookup ??= appLookup(device, this.platform, signal).byName(this.name);
    const matches = await this.lookup;
    signal.throwIfAborted();
    if (matches.length > 1) this.ambiguous = true;
    else if (matches.length === 1) this.id = matches[0];
    else if (home && home !== view.app) {
      // Some drivers enumerate bundle IDs only. A dispatched, uniquely
      // named desktop icon followed by a separate foreground read is enough.
      const foreground = await device.foregroundApp().catch(() => undefined);
      signal.throwIfAborted();
      if (foreground === view.app) this.id = view.app;
    }
    return this.id === view.app;
  }
}
