import { matchingControls, type Control, type Selector, type View } from '../../execution/step-model.js';
import { effectReceipt, type Impact } from '../../execution/intent.js';
import { InputEvidence } from './input-evidence.js';

type Requirement = 'read' | 'delivered';

function markers(view: View, effect: Impact, ocr: Iterable<string>, requirement?: Requirement) {
  const found = new Set<string>();
  function add(label: string) {
    const text = effectReceipt(effect, label, requirement);
    if (text) found.add(text);
  }
  for (const node of view.controls) {
    if (!node.secret && !node.editable) node.labels.forEach(add);
  }
  for (const label of ocr) add(label);
  return found;
}

function switchTarget(node: Control) {
  return node.checked !== undefined && /(?:Switch(?:Compat)?|Toggle|ToggleButton)$/i.test(node.role);
}

// Only the live conversation can compare the pre-dispatch screen and the
// result. Neither a tap acknowledgement nor a previous turn proves an effect.
class EffectReceipts {
  constructor(private readonly requirement?: Requirement) {}
  private readonly pending = new Map<Impact, { app: string; prior: Set<string> }>();
  private readonly confirmed = new Set<Impact>();

  // Record outcomes from the next ordinary observation. No effect requires
  // another read before dispatch, an approval or a per-action review.
  prepare(view: View, effects: Impact[], ocr: string[]) {
    const records = effects.map(effect => ({ effect, prior: markers(view, effect, ocr, this.requirement) }));
    return () => {
      for (const { effect, prior } of records) {
        this.confirmed.delete(effect);
        this.pending.set(effect, { app: view.app, prior });
      }
    };
  }

  observe(view: View, ocr: Iterable<string>) {
    for (const [effect, receipt] of this.pending) {
      if (receipt.app !== view.app) continue;
      if (![...markers(view, effect, ocr, this.requirement)].some(text => !receipt.prior.has(text))) continue;
      this.pending.delete(effect);
      this.confirmed.add(effect);
    }
  }

  missing(requested: readonly Impact[], app: string, ocr?: string) {
    return requested.some(effect => {
      if (this.confirmed.has(effect)) return false;
      const receipt = this.pending.get(effect);
      const text = ocr && effectReceipt(effect, ocr, this.requirement);
      return !text || !receipt || receipt.app !== app || receipt.prior.has(text);
    });
  }
}

// An acknowledgement and a visible effect can arrive in different observations.
// Keep each pending target separate, even when a later action succeeds.
export class ActionReceipts {
  readonly inputs = new InputEvidence();
  readonly effects: EffectReceipts;
  constructor(requirement?: Requirement) {
    this.effects = new EffectReceipts(requirement);
  }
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

  tapped(view: View, node: Control, selector: Selector, ocrQuery?: string) {
    if (switchTarget(node)) {
      this.switches.push({ app: view.app, window: view.window, selector, expected: !node.checked });
    }
    return this.inputs.selected(view, node, ocrQuery);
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
  get pendingEvidence() {
    return !!this.unconfirmedApp || this.pendingSwitch || !!this.inputs.pendingCount;
  }
}
