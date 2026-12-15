import { createHash } from 'node:crypto';
import type { CommentCloseProof } from './comment-panel.js';

export type Point = { x: number; y: number };
export type Bounds = { x: number; y: number; width: number; height: number };
export type AndroidCard = { label: string; ancestor: string; bounds: Bounds };
export interface Control {
  id: string;
  labels: string[];
  role: string;
  bounds: Bounds;
  card?: AndroidCard;
  enabled: boolean;
  clickable?: boolean;
  focused: boolean;
  editable: boolean;
  secret: boolean;
  navigation?: boolean;
  checked?: boolean;
  value?: string;
}
export interface View {
  app: string;
  window: string;
  windowIdentity?: string;
  width: number;
  height: number;
  rotation: number;
  controls: Control[];
  layout: unknown;
}
export type Selector = {
  id?: string; label?: string; role?: string;
  within?: string; cardX?: number; cardY?: number;
};

export function isScreenContainer(view: View, node: Control) {
  if (/^(?:XCUIElementType)?(?:Application|Window)$/.test(node.role)) return true;
  const container = /^(?:XCUIElementTypeOther|.*(?:Layout|SurfaceView|TextureView)|Canvas|Stack)$/.test(
    node.role,
  );
  return container && node.bounds.width >= view.width * 0.9 && node.bounds.height >= view.height * 0.9;
}

// Match the foreground system window as well as its native markers. A clock,
// an app's own lock screen or a normal launcher is not a device lock.
export function lockScreen(view: View) {
  const has = (id: string) => view.controls.some((node) => node.id === id);
  if (view.app === 'com.ohos.sceneboard')
    return has('ScreenLockRootComponent') || has('MainPageView_Screen_Lock_Home') ||
      (has('ScreenLock-QuickToolBar') && has('sl_clock'));
  if (view.app === 'com.android.systemui')
    return view.controls.some(({ id }) =>
      /^(?:com\.android\.systemui:id\/)?keyguard_(?:status_view|clock_container|pin_view|pattern_view|password_view|bouncer)$/.test(id));
  return view.app === 'com.apple.springboard' && (has('LockScreen') || has('SBUIPasscodeLockView'));
}

export function screenAvailable(view: View) {
  if (lockScreen(view)) throw Error('DEVICE_LOCKED');
  if (view.controls.some((c) => c.secret || /Alert|Dialog|Sheet/.test(c.role)))
    throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
}

export type LaunchStep = { kind: 'launch'; app: string; ability?: string; module?: string };
// These identifiers may become arguments to the device shell.
export function isAppIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(value);
}
export type BackStep = { kind: 'back'; selector?: Selector };
export type WaitStep = {
  kind: 'waitFor';
  selector: Selector;
  state: 'visible' | 'hidden';
  timeoutMs: number;
};
export type CommandStep = Step | BackStep | WaitStep | LaunchStep | { kind: 'goHome' };
export type Step =
  | { kind: 'tap'; selector: Selector }
  | { kind: 'tap'; point: Point }
  | { kind: 'swipe'; from: Point; to: Point; duration: number }
  | { kind: 'input'; selector: Selector; text: string; replace: boolean };
export type InstalledApp = { id: string; name?: string };
export interface StepDevice {
  isLocked?(): Promise<boolean>;
  listApps?(): Promise<InstalledApp[]>;
  snapshot(): Promise<View>;
  screenshot(): Promise<Buffer>;
  perform(step: Step, view: View, node?: Control, signal?: AbortSignal, verify?: () => Promise<boolean>):
    Promise<void | CommentCloseProof>;
  back(): Promise<void>;
  goHome?(signal?: AbortSignal): Promise<string>;
  launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal): Promise<string>;
  foregroundApp(): Promise<string>;
}

// Appium may report the device lock while the page source still shows the
// previous app. A driver without the probe can still use native markers.
export async function checkDeviceLock(device: StepDevice) {
  if (device.isLocked && await device.isLocked().catch(() => false)) throw Error('DEVICE_LOCKED');
}

type ObservationScope =
  | CommandStep
  | { kind: 'check'; selector?: Selector }
  | { kind: 'visualTap'; point: Point };

function isPassiveScreenText(view: View, node: Control) {
  return /^(?:Text|TextView|StaticText)$/.test(controlType(node)) &&
    node.clickable === false && !node.editable && !node.focused &&
    node.bounds.width >= 0.9 * view.width && node.bounds.height >= 0.9 * view.height;
}

function controlType(node: Control) {
  return node.role.slice(node.role.lastIndexOf('.') + 1).replace(/^XCUIElementType/, '');
}

export function isIconControl(node: Control) {
  return node.clickable === true && node.enabled && !node.editable && !node.secret &&
    /^(?:Button|Icon|Image|ImageButton|ImageView)$/.test(controlType(node));
}

function visualTapControls(view: View, hits: Control[]) {
  const button = hits.at(-1);
  if (
    !button || !isIconControl(button) ||
    button.bounds.width > view.width / 4 || button.bounds.height > view.height / 4
  ) return hits;
  // A video can expose its changing playback time in a screen-sized accessibility label
  // behind the toolbar. Keep the entire hit stack, including its order and geometry.
  return hits.map((node) => isPassiveScreenText(view, node) ? { ...node, labels: [] } : node);
}

export function containsPoint(r: Bounds, p: Point) {
  return r.x <= p.x && p.x < r.x + r.width && r.y <= p.y && p.y < r.y + r.height;
}

function controlState({ bounds, card, ...state }: Control) {
  return state;
}

function observedControl(node: Control) {
  if (!node.card) return node;
  const { card, ...control } = node;
  return control;
}

function controlsInGestureRegion(view: View, a: Point, b: Point) {
  return view.controls.filter(
    ({ bounds: r }) =>
      r.x <= Math.max(a.x, b.x) &&
      r.x + r.width > Math.min(a.x, b.x) &&
      r.y <= Math.max(a.y, b.y) &&
      r.y + r.height > Math.min(a.y, b.y),
  );
}

function relevantControls(view: View, scope?: ObservationScope) {
  if (!scope) return view.controls.map(observedControl);
  if (scope.kind === 'launch' || scope.kind === 'goHome' || (scope.kind === 'check' && !scope.selector))
    return [];
  if (scope.kind === 'back' && !scope.selector)
    return view.controls.map((node) => {
      const state = controlState(node);
      if (!isPassiveScreenText(view, node)) return state;
      // The elapsed time can tick while checking a system Back. Keep the total
      // duration, captions and other controls as evidence of the current page.
      const [label = '', ...rest] = state.labels;
      const time = /^(?:\d{1,2}:)?\d{1,2}:[0-5]\d(\s*\/\s*(?:\d{1,2}:)?\d{1,2}:[0-5]\d)?$/.exec(label);
      return time ? { ...state, labels: [{ duration: time[1] ?? '' }, ...rest] } : state;
    });
  if ('selector' in scope && scope.selector && (scope.selector.id || scope.selector.label)) {
    // Resolve the same unique control in the new tree. The driver uses its current bounds.
    const hits = matchingControls(view, scope.selector);
    const states = hits.map(n => n.card ? { ...controlState(n), within: n.card.label } : controlState(n));
    if (hits.length !== 1 || scope.kind === 'check' || scope.kind === 'waitFor') return states;
    const center = visibleCenter(view, hits[0].bounds);
    const nativeTap = scope.kind === 'tap' && !!scope.selector.id && !!scope.selector.role;
    const atTarget = view.controls.filter(n => {
      if (containsPoint(n.bounds, center)) return true;
      // A live Android player can shift a passive layout edge across the centre
      // by a pixel while its separately identified button keeps the same owner.
      if (!nativeTap || n.role !== 'android.widget.FrameLayout' || n.clickable !== false ||
          n.labels.length || n.editable || n.secret || n.focused) return false;
      const b = n.bounds;
      return containsPoint({ x: b.x - 2, y: b.y - 2, width: b.width + 4, height: b.height + 4 }, center);
    });
    return [states, atTarget.map((c) => [c.role, c.id])];
  }
  if (
    scope.kind === 'swipe' || scope.kind === 'visualTap' ||
    (scope.kind === 'tap' && 'point' in scope)
  ) {
    const a = pointInView(view, scope.kind === 'swipe' ? scope.from : scope.point);
    const b = scope.kind === 'swipe' ? pointInView(view, scope.to) : a;
    const hits = controlsInGestureRegion(view, a, b).map(observedControl);
    return scope.kind === 'visualTap' ? visualTapControls(view, hits) : hits;
  }
  return view.controls.map(observedControl);
}

function observationHash(device: string, view: View, controls: unknown) {
  return createHash('sha256')
    .update(JSON.stringify([
      device, view.app, view.window, view.width, view.height, view.rotation, controls,
    ]))
    .digest('hex');
}

export function observationId(device: string, view: View, scope?: ObservationScope) {
  return observationHash(device, view, relevantControls(view, scope));
}

export function swipeObservation(identity: string, view: View, step?: Extract<Step, { kind: 'swipe' }>) {
  const from = step && pointInView(view, step.from);
  const to = step && pointInView(view, step.to);
  const region = from && to ? controlsInGestureRegion(view, from, to) : view.controls;
  const edges: number[] = [];
  const controls = region.map((node) => {
    const { bounds } = node;
    const state = controlState(node);
    edges.push(bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height);
    return from && to ? [state, containsPoint(bounds, from), containsPoint(bounds, to)] : state;
  });
  const tolerance = identity.startsWith('android:')
    ? Math.max(2, Math.round(Math.min(view.width, view.height) * 0.005))
    : 0;
  return { state: observationHash(identity, view, controls), edges, tolerance };
}

export function sameSwipeObservation(
  a: ReturnType<typeof swipeObservation>,
  b: ReturnType<typeof swipeObservation>,
) {
  return a.state === b.state && a.edges.every((edge, i) => Math.abs(edge - b.edges[i]) <= a.tolerance);
}

export function guardObservation(
  identity: string,
  before: View,
  scope: ObservationScope,
  check?: (view: View) => void,
) {
  if (scope.kind === 'swipe') {
    const beforeSwipe = swipeObservation(identity, before, scope);
    return (current: View) => {
      check?.(current);
      // Allow slight player animation only while both endpoints keep the same control stack.
      if (!sameSwipeObservation(beforeSwipe, swipeObservation(identity, current, scope)))
        throw Error('STALE_OBSERVATION');
    };
  }
  const expected = observationId(identity, before, scope);
  return (current: View) => {
    check?.(current);
    if (observationId(identity, current, scope) !== expected) throw Error('STALE_OBSERVATION');
  };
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
  if (hits.length !== 1) return false;
  const [target] = hits;
  if (target.secret || target.id !== field.id || target.value !== expected) return false;
  if (field.id) return true;
  if (target.labels.some((label) => label !== expected && !field.labels.includes(label))) return false;
  return target.focused || (previous.length === 1 && current.length === 1);
}
