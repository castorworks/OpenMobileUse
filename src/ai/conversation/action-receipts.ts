import { matchingControls, type Control, type Selector, type View } from '../../execution/step-model.js';
import { confirmationTarget, effectReceipt, targetImpacts, type Impact } from '../../execution/intent.js';
import { InputEvidence } from './input-evidence.js';

function markers(view: View, effect: Impact, ocr: Iterable<string> = []) {
  const found = new Set<string>();
  function add(label: string) {
    const text = effectReceipt(effect, label);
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
  private readonly pending = new Map<Impact, { app: string; prior: Set<string>; confirmation: boolean }>();
  private readonly confirmed = new Set<Impact>();
  private otherWrite = false;

  get needsReview() { return this.otherWrite || this.pending.size > 0; }
  get awaiting() { return this.pending.size > 0; }

  // A new, explicit confirmation is a separate step. Never repeat the
  // original effect, including after unrelated navigation or a second wait.
  canAttempt(app: string, effects: Impact[], label: string) {
    return effects.every(effect => {
      const receipt = this.pending.get(effect);
      return !this.confirmed.has(effect) && (!receipt ||
        (receipt.app === app && !receipt.confirmation && confirmationTarget(label)));
    });
  }

  // Capture the baseline before the phone mutates, but commit nothing
  // until the executor reports that it dispatched this particular tap.
  prepare(view: View, effects: Impact[], label: string, ocr: string[], native?: Control) {
    const records = effects.map(effect => {
      const prior = markers(view, effect, ocr);
      for (const old of this.pending.get(effect)?.prior ?? []) prior.add(old);
      const confirmation = confirmationTarget(label) ||
        view.controls.some(c => !c.secret && c.labels.some(confirmationTarget) && targetImpacts(c).includes(effect)) ||
        ocr.some(text => confirmationTarget(text) && targetImpacts(undefined, text).includes(effect));
      return { effect, receipt: { app: view.app, prior, confirmation } };
    });
    const trackedSwitch = native && switchTarget(native);
    return () => {
      // Includes likes, follows and opaque visual gestures. If a more specific
      // receipt is unavailable, a new turn cannot safely repeat the operation.
      if (!effects.length && !trackedSwitch) this.otherWrite = true;
      for (const { effect, receipt } of records) this.pending.set(effect, receipt);
    };
  }

  confirm(previous: View, fresh: View) {
    if (previous.app !== fresh.app || previous.window !== fresh.window ||
        previous.windowIdentity !== fresh.windowIdentity) return;
    for (const [effect, receipt] of this.pending) {
      if (receipt.app !== fresh.app) continue;
      const first = markers(previous, effect);
      if (![...markers(fresh, effect)].some(text => first.has(text) && !receipt.prior.has(text))) continue;
      this.pending.delete(effect);
      this.confirmed.add(effect);
    }
  }

  // OCR evidence is admissible only on a finish that re-reads the exact
  // text with executeTextTarget before accepting the result.
  missing(requested: readonly Impact[], app: string, ocr?: string) {
    return requested.some(effect => {
      if (this.confirmed.has(effect)) return false;
      const receipt = this.pending.get(effect);
      const text = ocr && effectReceipt(effect, ocr);
      return !text || !receipt || receipt.app !== app || receipt.prior.has(text);
    });
  }
}

// An acknowledgement and a visible effect can arrive in different observations.
// Keep each pending target separate, even when a later action succeeds.
export class ActionReceipts {
  readonly inputs = new InputEvidence();
  readonly effects = new EffectReceipts();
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
    return !!this.unconfirmedApp || this.pendingSwitch || !!this.inputs.pendingCount || this.effects.awaiting;
  }
}
