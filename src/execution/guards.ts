import { createHash } from 'node:crypto';
import type { CommandStep, Control, Point, Selector, Step, StepDevice, View } from '../devices/types.js';
import type { ScreenState } from '../skills/types.js';
import { checkScreenState, getLockState } from '../skills/lock.js';
import { isWriteTarget } from './intent.js';
import { observationFailure } from './observation.js';
import { containsPoint, matchingControls, pointInView, visibleCenter } from './selectors.js';

// Match the foreground system window as well as its native markers. A clock,
// an app's own lock screen or a normal launcher is not a device lock.
export function lockScreen(view: View) {
  const has = (id: string) => view.controls.some((node) => node.id === id);
  if (view.app === 'com.ohos.sceneboard')
    return has('ScreenLockRootComponent') || has('MainPageView_Screen_Lock_Home') ||
      (has('ScreenLock-QuickToolBar') && has('sl_clock'));
  if (view.app === 'com.android.systemui')
    return view.controls.some(({ id }) =>
      /^(?:com\.android\.systemui:id\/)?keyguard_(?:status_view|clock_container|indication_area|bottom_area|pin_view|pattern_view|password_view|bouncer)$/.test(id));
  return view.app === 'com.apple.springboard' && (has('LockScreen') || has('SBUIPasscodeLockView'));
}

export function screenAvailable(view: View) {
  if (lockScreen(view)) throw observationFailure('DEVICE_LOCKED', 'SCREEN_LOCK_CONTROLS');
  if (view.controls.some(c => c.secret)) throw observationFailure('SENSITIVE_OR_BLOCKED_SCREEN', 'SCREEN_SECRET_CONTROL');
}

// Never wake or swipe here. A sleeping device can still expose the previous
// app, and Appium's lock probe can disagree with Android's native report.
export async function checkDeviceLock(device: StepDevice, state?: ScreenState) {
  if (!state && device.screen) state = await getLockState(device.screen);
  if (state) checkScreenState(state);
  const locked = await device.isLocked?.().catch(() => undefined);
  if (locked === true) throw Error('DEVICE_LOCKED');
  // A driver without probes still relies on native lock-screen markers.
  // Once probes are configured, at least one must explicitly confirm unlock.
  if ((state || device.screen || device.isLocked) && state?.lock !== 'unlocked' && locked !== false)
    throw observationFailure('LOCK_STATE_UNAVAILABLE', 'SCREEN_LOCK_UNVERIFIED');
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

function controlState({ bounds, card, ...state }: Control) {
  return state;
}

// A small carousel can rotate its passive caption and recreate its wrappers
// while the user stays on a detail page. System Back doesn't touch that row.
// Keep the viewport, child order, geometry and all actual actions in the check.
function backControls(view: View, capture = false) {
  let carousel: Control | undefined;
  const viewport = /^(Swiper|ViewPager2?|Carousel)$/;
  const anchors = new Set<string>();
  const slides = new Set<Control>();
  for (const node of view.controls) {
    const { bounds: b } = node;
    const role = controlType(node);
    const passive = node.enabled && node.clickable === false && !node.editable && !node.secret &&
      !node.focused && !node.navigation && node.checked === undefined;
    const caption = /^(Text|TextView|StaticText)$/.test(role) && node.labels.length === 1;
    const wrapper = /^(Stack|FrameLayout|ViewGroup|Image|ImageView)$/.test(role) && !node.labels.length;
    if (carousel && passive && (caption || wrapper)) {
      const r = carousel.bounds;
      if (b.x >= r.x && b.y >= r.y && b.x + b.width <= r.x + r.width &&
          b.y + b.height <= r.y + r.height && !isWriteTarget(node)) {
        slides.add(carousel).add(node);
        continue;
      }
    }
    carousel = undefined;
    if (passive && viewport.test(role) && node.id && !isWriteTarget(node) &&
        b.height <= view.height / 8 && b.width <= view.width * 0.9) {
      carousel = node;
    } else if (node.enabled && !node.secret && !node.editable && node.labels[0] && !isPassiveScreenText(view, node))
      anchors.add(node.labels[0]);
  }
  return view.controls.map(node => {
    const state = controlState(node);
    // On a sparse screen the rotating text itself may identify the page.
    if (anchors.size >= 2 && slides.has(node)) {
      if (viewport.test(controlType(node))) return { ...state, bounds: node.bounds };
      const id = node.id.replace(/^((?:\[\d+\])?viewid-)\d+$/, '$1');
      return { ...state, id, labels: [], bounds: node.bounds };
    }
    if (capture || !isPassiveScreenText(view, node)) return state;
    // Keep the total duration and caption, ignoring only elapsed playback time.
    const [label = '', ...rest] = state.labels;
    const time = /^(?:\d{1,2}:)?\d{1,2}:[0-5]\d(\s*\/\s*(?:\d{1,2}:)?\d{1,2}:[0-5]\d)?$/.exec(label);
    return time ? { ...state, labels: [{ duration: time[1] ?? '' }, ...rest] } : state;
  });
}

// A moving screenshot may grant system Back only for the carousel exception.
// Retain all geometry and playback labels, even those ignored by ordinary Back.
export function sameBackCapture(before: View, after: View) {
  const key = (view: View) => observationHash('', view, [
    view.windowIdentity, view.focusedEditorIdentity, backControls(view, true), view.controls.map(n => n.bounds),
  ]);
  return key(before) === key(after);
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
  if (scope.kind === 'launch' || scope.kind === 'switchApp' || scope.kind === 'goHome' || (scope.kind === 'check' && !scope.selector))
    return [];
  if (scope.kind === 'back' && !scope.selector) return [view.focusedEditorIdentity, backControls(view)];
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
      ...(view.visualFallback ? ['visual', view.windowIdentity, view.visualFallback.fingerprint] : []),
    ]))
    .digest('hex');
}

export function observationId(device: string, view: View, scope?: ObservationScope) {
  return observationHash(device, view, relevantControls(view, scope));
}

// Classify a failed comparison without persisting either observed page.
export function changedObservation(before: View, after: View, fallback = 'TARGET_CONTROLS_CHANGED') {
  const check = before.app !== after.app ? 'FOREGROUND_APP_CHANGED'
    : before.window !== after.window || before.windowIdentity !== after.windowIdentity ? 'FOREGROUND_WINDOW_CHANGED'
    : before.rotation !== after.rotation ? 'DISPLAY_ROTATION_CHANGED'
    : before.width !== after.width || before.height !== after.height ? 'DISPLAY_GEOMETRY_CHANGED'
    : !!before.visualFallback !== !!after.visualFallback ? 'OBSERVATION_SOURCE_CHANGED'
    : before.visualStatusBarHeight !== after.visualStatusBarHeight ? 'STATUS_BAR_INSET_CHANGED'
    : !before.visualMotion && after.visualMotion ? 'AUTOPLAY_REGION_DETECTED'
    : before.visualMotion && !after.visualMotion ? 'AUTOPLAY_REGION_INVALIDATED'
    : before.visualFallback?.fingerprint !== after.visualFallback?.fingerprint ? 'VISUAL_PIXELS_CHANGED'
    : fallback;
  return observationFailure('STALE_OBSERVATION', check);
}

export function checkVisualBounds(view: View, scope: ObservationScope) {
  const point = 'point' in scope ? scope.point :
    scope.kind === 'drag' || scope.kind === 'swipe' ? scope.from : undefined;
  const bar = view.visualStatusBarHeight;
  if (bar && ((point && pointInView(view, point).y < bar) ||
      ('to' in scope && pointInView(view, scope.to).y < bar)))
    throw observationFailure('VISUAL_TARGET_UNCLEAR', 'TARGET_IN_STATUS_BAR');
}

// A stable surrounding page proves nothing about a target inside a
// playing preview. A vertical list swipe may cross it from the gutter.
export function checkVisualTarget(view: View, scope: ObservationScope) {
  checkVisualBounds(view, scope);
  const point = 'point' in scope ? scope.point :
    scope.kind === 'drag' || scope.kind === 'swipe' ? scope.from : undefined;
  const area = view.visualMotion;
  if (!area) return;
  if (point && point.x >= area.left && point.x <= area.right &&
      point.y >= area.top && point.y <= area.bottom)
    throw observationFailure('VISUAL_TARGET_UNCLEAR', 'TARGET_IN_AUTOPLAY_REGION');
  if (scope.kind === 'drag' && scope.to.x >= area.left && scope.to.x <= area.right &&
      scope.to.y >= area.top && scope.to.y <= area.bottom)
    throw observationFailure('VISUAL_TARGET_UNCLEAR', 'TARGET_IN_AUTOPLAY_REGION');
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
  // Decimal layout rounding can shift a border on any platform. Endpoint
  // membership is part of the state above and must still match exactly.
  const shorter = Math.min(view.width, view.height);
  const tolerance = identity.startsWith('android:')
    ? Math.max(2, Math.round(shorter * 0.005))
    : Math.max(1, Math.min(3, Math.round(shorter * 0.002)));
  const state = step
    ? [controls, view.focusedEditorIdentity, view.controls.filter(n => n.focused).map(controlState)]
    : controls;
  return { state: observationHash(identity, view, state), edges, tolerance };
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
      checkVisualTarget(before, scope);
      checkVisualTarget(current, scope);
      // Allow slight player animation only while both endpoints keep the same control stack.
      if (!sameSwipeObservation(beforeSwipe, swipeObservation(identity, current, scope)))
        throw changedObservation(before, current, 'SWIPE_REGION_CHANGED');
    };
  }
  const expected = observationId(identity, before, scope);
  return (current: View) => {
    check?.(current);
    checkVisualTarget(before, scope);
    checkVisualTarget(current, scope);
    if (observationId(identity, current, scope) !== expected) throw changedObservation(before, current);
  };
}
