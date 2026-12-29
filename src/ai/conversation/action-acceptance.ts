import type { Control, Point, View } from '../../devices/types.js';
import { confirmationTarget, effectReceipt, isWriteTarget, type Impact } from '../../execution/intent.js';
import { containsPoint, pointInView } from '../../execution/selectors.js';
import { messageReceiptRequirement, type AcceptanceCriterion } from './intent.js';
import type { inspectFrame } from './perception.js';
import { changedVisualTarget } from './visual-change.js';
import { graphicEcho } from './graphic-echo.js';

type Source = 'native' | 'ocr' | 'visual';
export type CriterionResult = Pick<AcceptanceCriterion, 'effect' | 'condition' | 'minimum'> & {
  verified: boolean;
  level?: 'L1' | 'L2' | 'L3' | 'L4';
  afterAction?: number;
  source?: Source;
};
type Capture = Pick<Awaited<ReturnType<typeof inspectFrame>>, 'frame' | 'ocrImage' | 'screenText' | 'repeatedText' | 'dynamicRead'>;
type Reading = Point & { text: string; source: 'native' | 'ocr'; node?: Control };
type Sample = { view: View; readings: Reading[]; image?: Buffer };
type Tap = { node?: Control; label?: string; point: Point; effects: Impact[]; stateChange?: boolean };
type Echo = Point & { source: Reading['source']; id?: string };
type Pending = { before: Sample; tap: Tap; result: CriterionResult; goal: AcceptanceCriterion; echo?: Echo };
export type Citation = { node?: Control; line?: Point & { text: string }; point?: Point };

const key = (s: string) => s.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');
const near = (a: Point, b: Point) => Math.abs(a.x - b.x) < .025 && Math.abs(a.y - b.y) < .025;
const negative = /^(?:(?:消息)?(?:未发送|发送中|未送达|发送失败)|(?:转账|支付|付款|下单|提交|发布|删除|保存|操作)(?:失败|中)|(?:message )?(?:not sent|sending|not delivered|send failed|failed to send)|(?:payment|submission|order|transfer) (?:pending|failed)|failed|pending)[.。!！…]*$/iu;

function sample(view: View, captured?: Capture): Sample {
  const readings: Reading[] = [];
  for (const node of view.controls) {
    const { x, y, width, height } = node.bounds;
    if (node.secret || node.editable || width <= 0 || height <= 0 || x < 0 || y < 0 ||
        x + width > view.width || y + height > view.height) continue;
    for (const text of node.labels) if (text.trim()) readings.push({
      node, source: 'native', text: key(text), x: (x + width / 2) / view.width, y: (y + height / 2) / view.height,
    });
  }
  if (captured) for (const line of [...captured.screenText.values(), ...(captured.repeatedText ?? [])]) {
    if (!('statusBar' in line && line.statusBar) && !inEditor(view, line))
      readings.push({ x: line.x, y: line.y, text: key(line.text), source: 'ocr' });
  }
  return { view, readings, image: captured?.frame ?? captured?.ocrImage };
}

function inEditor(view: View, point: Point) {
  return view.controls.some(node => (node.secret || node.editable) && containsPoint(node.bounds, pointInView(view, point)));
}

function sameSurface(a: View, b: View) {
  return a.app === b.app && a.window === b.window && a.windowIdentity === b.windowIdentity &&
    a.width === b.width && a.height === b.height && a.rotation === b.rotation;
}

function hasScope(screen: Sample, goal: AcceptanceCriterion) {
  return !goal.scope || screen.readings.some(r => r.text === key(goal.scope!));
}

function eligible(p: Pending, screen: Sample) {
  return screen.view.app === p.before.view.app &&
    (p.goal.effect !== 'send' || (hasScope(screen, p.goal) &&
      !screen.view.controls.some(n => n.editable && !n.secret && n.value && p.goal.content &&
        key(n.value) === key(p.goal.content)))) &&
    !screen.readings.some(r => negative.test(r.text));
}

// Business receipts are whole status strings, never a model assertion or
// a pre-existing label. A requested read/delivery receipt has a higher bar.
function receipt(p: Pending, current: Sample, request: string) {
  const { effect, content } = p.goal;
  if (effect === 'state') return;
  if (content && !current.readings.some(row => row.text === key(content) &&
      (effect !== 'send' || changedReading(p, row, current))) &&
      !p.before.view.controls.some(n => n.editable && !n.secret && n.value && key(n.value) === key(content))) return;
  const requirement = effect === 'send' ? messageReceiptRequirement(request) : undefined;
  const prior = new Set(p.before.readings.map(r => effectReceipt(effect, r.text, requirement) ?? ''));
  return current.readings.find(({ text }) => {
    const status = effectReceipt(effect, text, requirement);
    return status && !prior.has(status) && (!content || key(content) !== text);
  });
}

// Repeated text has no unique tap ref. On the same surface, compare the
// ordered occurrences from the editor outward. Only the additional row at
// the insertion end can qualify. Scrolling or a draft alone cannot add one.
function appendedRow(p: Pending, row: Reading, current: Sample, previous: Reading[]) {
  if (!sameSurface(p.before.view, current.view) || previous.some(r => r.source !== row.source)) return false;
  const editor = p.tap.point.y;
  const side = Math.sign(row.y - editor);
  const distance = (r: Reading) => (r.y - editor) * side;
  const compare = (a: Reading, b: Reading) => distance(a) - distance(b);
  const rows = current.readings.filter(r => r.source === row.source && r.text === row.text).sort(compare);
  if (rows.length !== previous.length + 1 || rows[0] !== row || distance(row) < .025 ||
      rows.some((r, i) => i > 0 && distance(r) - distance(rows[i - 1]) < .015)) return false;
  return previous.sort(compare).every((old, i) => {
    const retained = rows[i + 1];
    return distance(old) > 0 && Math.abs(old.x - retained.x) < .035 &&
      distance(retained) >= distance(old) - .025 && old.node?.id === retained.node?.id;
  });
}

function changedReading(p: Pending, row: Reading, current: Sample) {
  const { before, goal, tap } = p;
  if (goal.content && key(goal.content) !== row.text) return false;
  if (goal.effect === 'state') {
    const sameControl = tap.node && row.node && (tap.node.id ? tap.node.id === row.node.id : tap.node.labels.includes(row.text)) &&
      tap.node.role === row.node.role && near(tap.point, row);
    if (tap.node?.checked !== undefined)
      return !!sameControl && !!goal.expectedState && row.node?.checked === (goal.expectedState === 'on') &&
        row.node.checked !== tap.node.checked;
    if (!goal.content && !sameControl && !near(tap.point, row)) return false;
  } else if (goal.effect === 'send') {
    // OCR may see the draft in the editor beside the original action.
    if (!goal.content || (row.source === 'ocr' && Math.abs(row.y - tap.point.y) < .025)) return false;
  } else return false;
  const previous = before.readings.filter(old => old.text === row.text &&
    !(old.source === 'ocr' && goal.effect === 'send' && Math.abs(old.y - tap.point.y) < .025));
  if (!previous.length) return true;
  if (goal.effect !== 'send') return false;
  if (row.node?.id && previous.every(old => old.node?.id && old.node.id !== row.node!.id))
    return previous.every(old => current.readings.some(r => r.node?.id === old.node!.id && r.text === row.text));
  return appendedRow(p, row, current, previous);
}

// The classifier may put literal anchors only in the condition. Recover
// only unique, visible values also supplied verbatim in the original request.
function bindDraft(goal: AcceptanceCriterion, request: string, before: Sample, tap: Tap) {
  if (goal.effect !== 'send' || goal.minimum !== 'L3' || (goal.content && goal.scope)) return goal;
  const literal = (s: string) => s.length >= 2 && key(request).includes(s) && key(goal.condition).includes(s);
  const unique = (values: string[]) => {
    const matches = new Set(values.filter(literal));
    return matches.size === 1 ? [...matches][0] : undefined;
  };
  const content = goal.content ?? unique([
    ...before.view.controls.flatMap(n => n.editable && n.focused && !n.secret && n.value ? [key(n.value)] : []),
    ...before.readings.filter(r => r.source === 'ocr' && Math.abs(r.y - tap.point.y) < .025 &&
      Math.abs(r.x - tap.point.x) > .03).map(r => r.text),
  ]);
  const scope = goal.scope ?? unique(before.readings.filter(r => r.y < .18 && r.text !== content &&
    !r.node?.clickable && !r.node?.navigation).map(r => r.text));
  return scope ? { ...goal, content, scope } : goal;
}

// An exact draft can become a passive result even when duplicate text has
// no selectable reference. Bind it to one scope, dispatch and insertion end.
// Never authorize a gesture from this evidence.
function draftEcho(p: Pending, screen: Sample): Echo | undefined {
  const { goal, tap, before } = p;
  if (goal.effect !== 'send' || p.result.minimum !== 'L3' || !goal.content || !goal.scope ||
      !sameSurface(before.view, screen.view) || before.view.visualMotion || screen.view.visualMotion) return;
  const content = key(goal.content);
  const scope = key(goal.scope);
  const anchors = (s: Sample) => s.readings.filter(r => r.text === scope);
  const [anchor, other] = anchors(before);
  const [active, duplicate] = anchors(screen);
  if (!anchor || other || !active || duplicate || !near(anchor, active)) return;
  const inDraft = (r: Reading) => r.source === 'ocr' && r.text === content &&
    Math.abs(r.y - tap.point.y) < .025 && Math.abs(r.x - tap.point.x) > .03;
  const typed = before.view.controls.filter(n => n.editable && !n.secret && n.value && key(n.value) === content);
  const cleared = typed.length === 1 && screen.view.controls.some(n => n.editable && !n.secret &&
    n.id === typed[0].id && n.role === typed[0].role && n.value === '');
  if (!cleared && (before.readings.filter(inDraft).length !== 1 || screen.readings.some(inDraft) ||
      !tap.label || screen.readings.some(r => r.text === key(tap.label!)))) return;
  const [row, extra] = screen.readings.filter(r => r.text === content && changedReading(p, r, screen));
  if (!row || extra || row.node?.clickable || row.node?.navigation) return;
  const previous = before.readings.filter(old => old.text === content && !inDraft(old));
  if (previous.length && (!appendedRow(p, row, screen, previous) ||
      !previous.some(r => Math.abs(r.x - row.x) < .035))) return;
  return { x: row.x, y: row.y, source: row.source, id: row.node?.id };
}

function sameEcho(a?: Echo, b?: Echo) {
  return a && b && a.source === b.source && a.id === b.id && near(a, b);
}

// Hold one pre-action observation in memory until the next decision. Only
// the checked summary survives navigation. No screenshots go into history.
export class ActionAcceptance {
  private pending?: Pending;
  private readonly results: CriterionResult[];

  constructor(private readonly goals: AcceptanceCriterion[], private readonly request: string) {
    this.results = goals.map(({ effect, condition, minimum }) => ({
      effect, condition, minimum: effect === 'send' && messageReceiptRequirement(request) ? 'L4' : minimum,
      verified: false,
    }));
  }

  get complete() { return this.results.every(r => r.verified); }
  get attempted() { return this.results.some(r => r.afterAction !== undefined); }
  get awaiting() { return !!this.pending; }
  get hasDraftEcho() { return !!this.pending?.echo; }
  get checkingGraphic() {
    const p = this.pending;
    return !!p && p.goal.effect === 'send' && p.result.minimum === 'L3' &&
      !!p.goal.scope && !p.goal.content && !!p.before.image && !!p.tap.label;
  }
  get unstartedEffect() {
    const next = this.results.find(r => !r.verified);
    if (next && !next.afterAction && next.effect !== 'state') return next.effect;
  }
  get canCheck() {
    return this.awaiting || !!this.goals[this.results.findIndex(r => !r.verified)]?.expectedState;
  }
  get summary() { return this.results.map(r => ({ ...r })); }
  get context() {
    return this.results.map((result, i) => ({ ...this.goals[i], ...result }));
  }

  // Do not consume a criterion until the corresponding dispatch succeeds.
  // An explicit, newly presented confirmation may complete a multi-step form.
  prepare(view: View, captured: Capture, tap: Tap) {
    const index = this.results.findIndex(r => !r.verified);
    const goal = this.goals[index];
    const label = tap.label ?? tap.node?.labels[0] ?? '';
    const prior = this.pending;
    const confirm = prior && prior.before.view.app === view.app && confirmationTarget(label) &&
      !prior.before.readings.some(r => r.text === key(label));
    if (prior && !confirm) return 'blocked';
    const stateChange = !tap.effects.length &&
      (tap.stateChange || (tap.node && isWriteTarget(tap.node)) || isWriteTarget(label));
    const matches = goal && (goal.effect === 'state' ? stateChange : tap.effects.includes(goal.effect));
    if (!matches && !confirm) {
      if (tap.effects.some(effect => this.goals.some(g => g.effect === effect)) ||
          (stateChange && this.goals.some(g => g.effect === 'state'))) return 'blocked';
      return;
    }
    if (confirm && tap.effects.length && !matches) return 'blocked';
    const before = sample(view, captured);
    const bound = bindDraft(goal, this.request, before, tap);
    const result = this.results[index];
    if (!hasScope(before, goal)) return 'blocked';
    if (goal.effect === 'state' && tap.node?.checked !== undefined &&
        (!goal.expectedState || tap.node.checked === (goal.expectedState === 'on'))) return 'blocked';
    if (goal.effect === 'send' && goal.content && view.controls.some(n => n.editable && !n.secret &&
        n.focused && n.value && key(n.value) !== key(goal.content!))) return 'blocked';
    return (afterAction: number) => {
      result.level = 'L1';
      result.afterAction = afterAction;
      this.pending = { before, tap, result, goal: bound };
    };
  }

  observe(view: View, captured: Capture) {
    const p = this.pending;
    if (!p) return;
    const previous = p.echo;
    p.echo = undefined;
    const current = sample(view, captured);
    if (!eligible(p, current)) return;
    const marker = receipt(p, current, this.request);
    if (marker) {
      this.accept(p, 'L4', marker.source);
      return true;
    }
    // A wait already supplies the second live observation. Settle before
    // the next decision so the planner sees which occurrence is outstanding.
    if (!captured.dynamicRead) p.echo = draftEcho(p, current);
    if (p.echo && sameEcho(previous, p.echo)) {
      this.accept(p, 'L3', p.echo.source);
      return true;
    }
    if (sameSurface(p.before.view, view) && (current.readings.some(row => changedReading(p, row, current)) ||
        (p.tap.label && p.before.readings.some(r => r.text === key(p.tap.label!) && near(r, p.tap.point)) &&
          !current.readings.some(r => r.text === key(p.tap.label!))) ||
        p.before.view.controls.some(n => n.editable && !n.secret && n.value &&
          view.controls.some(c => c.editable && !c.secret && c.id === n.id && c.value === ''))))
      p.result.level = 'L2';
  }

  // A semantic citation must be tied to the live observation, new since
  // this dispatch, and still present on an independent read before leaving.
  async verify(view: View, captured: Capture, citation: Citation, fresh: View, reread?: Capture) {
    const p = this.pending;
    const echo = p?.echo;
    if (p) p.echo = undefined;
    if (!sameSurface(view, fresh)) return;
    if (!p) {
      // An already-satisfied toggle should never be flipped just to get a receipt.
      const i = this.results.findIndex(r => !r.verified);
      const goal = this.goals[i], control = citation.node;
      if (!goal?.expectedState || goal.effect !== 'state' || goal.minimum !== 'L3' ||
          !control || control.checked !== (goal.expectedState === 'on') ||
          !control.labels.some(label => label && key(this.request).includes(key(label))) ||
          !hasScope(sample(view, captured), goal) || !hasScope(sample(fresh, reread), goal)) return;
      const [match, other] = fresh.controls.filter(n => !n.secret && !n.editable && n.id === control.id &&
        n.role === control.role && n.labels.some(label => control.labels.includes(label)));
      if (match && !other && match.checked === control.checked)
        Object.assign(this.results[i], { verified: true, level: 'L3', source: 'native' });
      return;
    }
    const current = sample(view, captured), stable = sample(fresh, reread);
    if (!eligible(p, current) || !eligible(p, stable)) return;
    const marker = receipt(p, stable, this.request);
    if (marker) return this.accept(p, 'L4', marker.source);
    if (p.result.minimum !== 'L3' || !sameSurface(p.before.view, view) ||
        !hasScope(current, p.goal) || !hasScope(stable, p.goal)) return;
    const { line, node, point } = citation;
    // Use the actual draft as the template. A reply can push the result
    // away from the decision point before the independent read completes.
    if (this.checkingGraphic && p.before.image && current.image && stable.image &&
        !captured.dynamicRead && !reread?.dynamicRead && !view.visualMotion && !fresh.visualMotion &&
        !p.before.view.visualMotion && [current, stable].every(s =>
          !s.readings.some(r => r.text === key(p.tap.label!) && near(r, p.tap.point))) &&
        await graphicEcho(p.before.image, current.image, stable.image, p.tap.point)) {
      this.accept(p, 'L3', 'visual');
      return true;
    }
    if (!line && !node && !point && echo && !reread?.dynamicRead && sameEcho(echo, draftEcho(p, stable))) {
      this.accept(p, 'L3', echo.source);
      return true;
    }
    const row = current.readings.find(r => point ? near(r, point) && changedReading(p, r, current) :
      (node && r.node === node) || (line && r.source === 'ocr' && r.text === key(line.text) && near(r, line)));
    if (row && changedReading(p, row, current) && stable.readings.some(r => r.text === row.text && r.source === row.source &&
        near(row, r) && r.node?.id === row.node?.id && r.node?.checked === row.node?.checked && changedReading(p, r, stable))) {
      this.accept(p, 'L3', row.source);
      return true;
    }
    if (!point || p.goal.content || p.tap.node?.checked !== undefined || !p.before.image || !captured.frame || !stable.image ||
        view.visualMotion || fresh.visualMotion || p.before.view.visualMotion ||
        inEditor(view, point) || inEditor(fresh, point)) return;
    if (p.goal.effect === 'send' && (Math.abs(point.y - p.tap.point.y) < .03 ||
        current.readings.some(r => near(r, p.tap.point) && r.text === key(p.tap.label ?? '')))) return;
    if (p.goal.effect === 'state' && !near(p.tap.point, point)) return;
    if (await changedVisualTarget(p.before.image, captured.frame, stable.image, point)) {
      this.accept(p, 'L3', 'visual');
      return true;
    }
  }

  private accept(p: Pending, level: 'L3' | 'L4', source: Source) {
    Object.assign(p.result, { verified: true, level, source });
    this.pending = undefined;
  }
}
