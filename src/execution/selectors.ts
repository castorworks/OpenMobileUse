import type { Bounds, Control, Point, Selector, Step, View } from '../devices/types.js';

export function isScreenContainer(view: View, node: Control) {
  if (/^(?:XCUIElementType)?(?:Application|Window)$/.test(node.role)) return true;
  const container = /^(?:XCUIElementTypeOther|.*(?:Layout|SurfaceView|TextureView)|Canvas|Stack)$/.test(
    node.role,
  );
  return container && node.bounds.width >= view.width * 0.9 && node.bounds.height >= view.height * 0.9;
}

// These identifiers may become arguments to the device shell.
export function isAppIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(value);
}

export function containsPoint(r: Bounds, p: Point) {
  return r.x <= p.x && p.x < r.x + r.width && r.y <= p.y && p.y < r.y + r.height;
}

function inSelectedCard(node: Control, selector: Selector) {
  if (!selector.within) return true;
  if (node.card?.label !== selector.within) return false;
  const { cardX, cardY } = selector;
  if (cardX === undefined && cardY === undefined) return true;
  return cardX !== undefined && cardY !== undefined &&
    containsPoint(node.bounds, cardPoint(node.card.bounds, cardX, cardY));
}

export function matchingControls(view: View, selector: Selector) {
  return view.controls.filter(
    (n) =>
      (!selector.id || n.id === selector.id) &&
      (!selector.label || n.labels.includes(selector.label)) &&
      (!selector.role || n.role === selector.role) &&
      inSelectedCard(n, selector),
  );
}
export function cardPoint(bounds: Bounds, x: number, y: number): Point {
  return { x: bounds.x + x * bounds.width, y: bounds.y + y * bounds.height };
}
export function uniqueSelector(view: View, node: Control, allowCard = true) {
  const candidates: Selector[] = [];
  if (node.id) candidates.push({ id: node.id, role: node.role });
  const card = allowCard && node.card;
  if (node.id && card) candidates.push({ id: node.id, role: node.role, within: card.label });
  for (const label of node.labels) candidates.push({ label, role: node.role });
  const unique = candidates.find((s) => matchingControls(view, s).length === 1);
  if (unique || !card || !node.id) return unique;
  const center = visibleCenter(view, node.bounds);
  if (!containsPoint(card.bounds, center)) return;
  const relative: Selector = {
    id: node.id, role: node.role, within: card.label,
    cardX: (center.x - card.bounds.x) / card.bounds.width,
    cardY: (center.y - card.bounds.y) / card.bounds.height,
  };
  if (matchingControls(view, relative).length === 1) return relative;
}

// Only a native editor can own keyboard input. A role without an id or
// label is an input-only selector and must never authorize an ordinary tap.
export function anonymousInput(view: View, node: Control): Selector | undefined {
  if (!node.editable || node.id || node.labels.length || !node.role || !node.enabled ||
      !node.focused || node.secret || node.value === undefined) return;
  // Android can report an entire tree as android.view.View. Passive peers
  // with the same class cannot receive keyboard input.
  if (view.controls.some(c => c !== node && (c.editable || c.secret))) return;
  return { role: node.role };
}

export function resolveControl(view: View, selector: Selector, input: boolean) {
  const focusedOnly = input && !selector.id && !selector.label;
  const hits = matchingControls(view, selector).filter(
    (n) => !focusedOnly || (n.focused && (n.editable || n.secret)),
  );
  if (!hits.length) throw new Error(focusedOnly ? 'NO_FOCUSED_FIELD' : 'ELEMENT_NOT_FOUND');
  if (hits.length !== 1)
    throw new Error(
      'AMBIGUOUS_ELEMENT: ' +
        hits.length +
        ' matches (' +
        [...new Set(hits.map((n) => n.role))].slice(0, 5).join(', ') +
        ')',
    );
  const n = hits[0];
  if (!n.enabled) throw new Error('ELEMENT_DISABLED');
  if (input && (n.secret || !n.editable)) throw new Error('ORDINARY_EDITABLE_FIELD_REQUIRED');
  return n;
}
export function pointInView(view: View, p: Point): Point {
  return { x: Math.round(p.x * (view.width - 1)), y: Math.round(p.y * (view.height - 1)) };
}
export function visibleCenter(view: View, b: Bounds): Point {
  const l = Math.max(0, b.x),
    t = Math.max(0, b.y),
    r = Math.min(view.width, b.x + b.width),
    bottom = Math.min(view.height, b.y + b.height);
  if (r <= l || bottom <= t) throw new Error('ELEMENT_OUTSIDE_SCREEN');
  return { x: Math.floor((l + r) / 2), y: Math.floor((t + bottom) / 2) };
}

export function inputValue(before: string, step: Extract<Step, { kind: 'input' }>) {
  return step.replace ? step.text : before + step.text;
}

// A generated ID can change within one edit. Only follow the original native
// editor after an edit, never choose a new target at dispatch by position.
export function retainedEditor(before: View, after: View, field: Control): Control | undefined {
  if (!before.focusedEditorIdentity || after.focusedEditorIdentity !== before.focusedEditorIdentity ||
      before.app !== after.app || !before.windowIdentity || before.windowIdentity !== after.windowIdentity ||
      before.window !== after.window || before.rotation !== after.rotation ||
      before.width !== after.width || before.height !== after.height) return;
  const soleEditor = (view: View) => {
    const [node, other] = view.controls.filter(c => c.editable || c.secret);
    if (!other && node?.enabled && node.focused && !node.secret && node.id) return node;
  };
  const current = soleEditor(after);
  if (!current || soleEditor(before) !== field || current.role !== field.role ||
      after.controls.some(c => c !== current && c.id === field.id)) return;
  const a = field.bounds, b = current.bounds;
  if (a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height) return current;
}

export function hasWrittenValue(
  before: View,
  after: View,
  field: Control,
  selectorLabel: string | undefined,
  expected: string,
) {
  if (
    after.app !== before.app ||
    after.rotation !== before.rotation ||
    after.width !== before.width ||
    after.height !== before.height ||
    (after.window !== before.window &&
      (!before.windowIdentity || after.windowIdentity !== before.windowIdentity))
  )
    return false;

  const peers = (v: View) => v.controls.filter((n) => n.editable && n.role === field.role);
  const previous = peers(before);
  const current = peers(after);
  // Harmony can change the accessibilityId on every dump. An id-less search box can
  // also replace its placeholder label with the query while suggestions echo the query below it.
  const { x, y, width, height } = field.bounds;
  let matches = (n: Control) =>
    n.bounds.x === x && n.bounds.y === y && n.bounds.width === width && n.bounds.height === height;
  if (field.id) matches = (n) => n.id === field.id;
  else if (!current.some(matches) && selectorLabel && selectorLabel !== field.value)
    matches = (n) => n.labels.includes(selectorLabel);
  if (previous.filter(matches).length !== 1) return false;
  const hits = current.filter(matches);
  if (!hits.length && field.id) return retainedEditor(before, after, field)?.value === expected;
  if (hits.length !== 1) return false;
  const [target] = hits;
  if (target.secret || target.id !== field.id || target.value !== expected) return false;
  if (field.id) return true;
  if (target.labels.some((label) => label !== expected && !field.labels.includes(label))) return false;
  return target.focused || (previous.length === 1 && current.length === 1);
}
