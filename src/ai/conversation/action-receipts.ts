import { matchingControls, type Control, type Selector, type View } from '../../execution/step-model.js';
import { InputEvidence } from './input-evidence.js';

// An acknowledgement and a visible effect can arrive in different observations.
// Keep each pending target separate, even when a later action succeeds.
export class ActionReceipts {
  readonly inputs = new InputEvidence();
  private readonly pending = new Set<string>();
  private switches: { app: string; window: string; selector: Selector; expected: boolean }[] = [];
  private recoveredApp?: string;

  guardLaunch(targetApp: string) {
    if (this.pending.has(targetApp) || this.recoveredApp === targetApp)
      throw Error('APP_LAUNCH_ALREADY_ATTEMPTED');
  }

  expectForeground(targetApp: string) {
    this.pending.add(targetApp);
  }

  observeForeground(app: string) {
    // After leaving an observed app the user can legitimately ask to return.
    if (this.recoveredApp !== app) this.recoveredApp = undefined;
    if (this.pending.delete(app)) this.recoveredApp = app;
  }

  get unconfirmedApp() {
    return this.pending.values().next().value;
  }

  tapped(view: View, node: Control, selector: Selector) {
    if (node.checked !== undefined && /(?:Switch(?:Compat)?|Toggle|ToggleButton)$/i.test(node.role)) {
      this.switches.push({ app: view.app, window: view.window, selector, expected: !node.checked });
    }
    return this.inputs.selected(view, node);
  }

  waitingForSwitch(view: View, node: Control) {
    return this.switches.some(s => s.app === view.app && s.window === view.window &&
      matchingControls(view, s.selector).includes(node) && node.checked !== s.expected);
  }

  // A switch may optimistically flip and immediately revert. Keep the
  // expectation through the model decision, until finish or another action.
  confirmSwitches(view: View) {
    const confirmed: { node: Control; selector: Selector }[] = [];
    this.switches = this.switches.filter(s => {
      if (s.app !== view.app || s.window !== view.window) return true;
      const [node, other] = matchingControls(view, s.selector);
      if (!node || other || node.checked !== s.expected) return true;
      confirmed.push({ node, selector: s.selector });
      return false;
    });
    return confirmed;
  }

  get pendingSwitch() { return this.switches.length > 0; }
  get pendingEvidence() { return !!this.unconfirmedApp || this.pendingSwitch || !!this.inputs.pendingCount; }
}
