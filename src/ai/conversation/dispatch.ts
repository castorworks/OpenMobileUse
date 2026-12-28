import { ActionExecutor, AppNotForeground } from '../../execution/executor.js';
import { guardHome } from './local.js';
import { appLookup } from '../../skills/application.js';
import type { inspectFrame } from './perception.js';
import type { ActionReceipts } from './action-receipts.js';
import { sampleScroll, scrollStart } from './scroll-evidence.js';
import type { Platform } from '../../devices/types.js';
import { readObservation, reason } from '../../execution/observation.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { swipePreviewChanged } from '../../perception/image/matching.js';
import { compileStep } from '../../execution/steps.js';
import { type singleSwipeRequest, swipeStart, verifySingleSwipe, type SwipeStart } from '../../features/video/single-swipe.js';
import {
  guardObservation, matchingControls, observationId, sameSwipeObservation, type swipeObservation,
  type Control, type Selector, type StepDevice, type View,
} from '../../execution/step-model.js';

export type PendingInput = {
  before: View;
  field: Control;
  selector: Selector;
  text: string;
  recording: RecordedStep;
  description: string;
};

export type PendingLaunch = { targetApp: string; recording: RecordedStep; description: string };
export type SingleSwipe = {
  start?: SwipeStart; report?: { status: string; reason?: string; answer: string };
  readback?: Awaited<ReturnType<typeof verifySingleSwipe>>;
};
type NativeOutcome = {
  outcome: string;
  signature?: string;
  matches?: string[];
  pendingLaunch?: PendingLaunch;
  pendingInput?: PendingInput;
  priorLabels?: Set<string>;
  scrollStart?: ReturnType<typeof scrollStart>;
  home?: string;
};

export function nativeDispatcher(
  device: StepDevice, identity: string, platform: Platform,
  signal: AbortSignal, bounded: AbortSignal, record: (step: RecordedStep) => Promise<void>, receipts: ActionReceipts,
  swipeRequest: ReturnType<typeof singleSwipeRequest>, single: SingleSwipe, measureDistance = false,
) {
  const executor = new ActionExecutor(device, identity, bounded);
  const apps = appLookup(device, platform, bounded);
  const observe = () => readObservation(() => device.snapshot(), bounded);
  let lastSwipePreview: Buffer | undefined;
  let lastSwipeView: ReturnType<typeof swipeObservation> | undefined;
  const { inputs } = receipts;

  async function dispatch(
    name: string, a: Record<string, string>, description: string, view: View,
    { target, captured, native, page, pixels, checkTarget, lastDispatch, beforeDispatch, ocrQuery, direct }: {
      direct?: boolean;
      ocrQuery?: string;
      target?: { node: Control; selector: Selector };
      captured: Awaited<ReturnType<typeof inspectFrame>>; native: ReturnType<typeof swipeObservation>;
      page: string; pixels?: Buffer; checkTarget: (view: View) => void; lastDispatch: string;
      beforeDispatch: () => void;
    },
  ): Promise<NativeOutcome> {
    const { frame, screenText } = captured;
    let command: { action: string; [field: string]: unknown };
    if (name === 'open_app_by_name') {
      const matches = await apps.byName(a.name);
      if (!matches.length) throw Error('APP_NAME_UNRESOLVED');
      if (matches.length > 1) return { outcome: 'AMBIGUOUS_APP_NAME', matches };
      command = { action: 'launchApp', app: matches[0] };
    } else if (name === 'launch_app') command = { action: 'launchApp', app: await apps.byId(a.app) };
    else if (name === 'home') command = { action: 'goHome' };
    else if (name === 'dismiss_keyboard') command = { action: 'dismissKeyboard' };
    else if (name === 'swipe') {
      // Leave overlapping rows on the screen when reading autoplay cards.
      const distance = !captured.singleFrame && view.visualMotion && (a.direction === 'up' || a.direction === 'down') ? 0.36 : undefined;
      const measuring = measureDistance && platform === 'android' && !view.visualFallback &&
        (a.direction === 'up' || a.direction === 'down');
      // Keep substantial overlap instead of flinging past the next set of
      // anchors. The gesture length itself is never a displacement reading.
      const lower = measuring ? .82 : .78;
      const [fromX, fromY, toX, toY] = (
        {
          // Keep overlapping rows in view and avoid starting a gesture in
          // the pinned search bar or category strip.
          up: distance ? [0.5, 0.8, 0.5, 0.8 - distance] : [0.5, lower, 0.5, 0.26],
          down: distance ? [0.5, 0.42, 0.5, 0.42 + distance] : [0.5, 0.26, 0.5, lower],
          left: [0.78, 0.5, 0.26, 0.5],
          right: [0.26, 0.5, 0.78, 0.5],
        } as Record<string, number[]>
      )[a.direction];
      command = { action: 'swipe', fromX, fromY, toX, toY,
        ...(distance ? { durationMs: 700 } : measuring ? { durationMs: 950 } : {}) };
    } else if (name === 'input_text')
      command = { action: 'input', ...target!.selector, text: a.text, replace: true };
    else command = { action: name, ...target?.selector };
    const { step } = await compileStep(command, platform);
    const limitedSwipe = step.kind === 'swipe' ? swipeRequest : undefined;
    // A feed may keep the same controls while only the rendered item or its caption changes.
    // Use frame changes for swipes only. They do not verify that a new item was read.
    const swipeView = step.kind === 'swipe' ? native : undefined;
    const signature = JSON.stringify([
      swipeView ? page : observationId(identity, view, step),
      swipeView && !view.visualMotion ? [...screenText.values()] : view.controls.map((c) => c.id || c.labels[0]),
      command,
    ]);
    const preview = name === 'swipe' && frame && !view.visualMotion ? pixels : undefined;
    let atDispatch = view;
    const checkFresh = (fresh: View) => {
      checkTarget(fresh);
      atDispatch = fresh;
    };
    const decisionFrame = (captured.singleFrame || (direct && !view.visualFallback)) &&
      (step.kind === 'tap' || step.kind === 'dismissKeyboard' || step.kind === 'back' ||
        (step.kind === 'swipe' && !measureDistance && !limitedSwipe)) ? view : undefined;
    const validate = decisionFrame ? checkFresh : step.kind === 'goHome' ? guardHome(identity, view, checkFresh) :
      guardObservation(identity, view, step, checkFresh);
    if (limitedSwipe && single.start) return { outcome: 'SWIPE_LIMIT_REACHED' };
    if (step.kind === 'tap' && target && receipts.waitingForSwitch(view, target.node))
      return { outcome: 'SWITCH_STATE_UNVERIFIED' };
    if (signature === lastDispatch &&
      (!swipeView || (lastSwipeView && sameSwipeObservation(lastSwipeView, swipeView))) &&
      !(preview && swipePreviewChanged(lastSwipePreview, preview)))
      return { outcome: 'NO_PROGRESS' };
    if (step.kind === 'input') {
      if (target!.node.value === step.text) {
        validate(await observe());
        await record(recordStep(view, { action: 'check', ...target!.selector }, target!.node));
        inputs.verified(view.app, target!.selector, step.text);
        return { outcome: 'observed', signature };
      }
      if (inputs.attempted(view.app, target!.node, step.text)) return { outcome: 'INPUT_ALREADY_ATTEMPTED' };
    }
    let home;
    const priorLabels = name === 'swipe'
      ? new Set(view.controls.flatMap((c) => c.labels))
      : undefined;
    const recording = recordStep(view, command, target?.node);
    let scroll: ReturnType<typeof scrollStart>;
    let sample: Awaited<ReturnType<typeof sampleScroll>>;
    const capture = measureDistance && platform === 'android' && step.kind === 'swipe' &&
      (a.direction === 'up' || a.direction === 'down');
    try {
      const result = await executor.execute(step, fresh => {
        validate(fresh);
        beforeDispatch();
      }, {
        decisionFrame,
        inspectFrame: capture ? async () => { sample = await sampleScroll(device, view, bounded); } : undefined,
        beforeSwipe(fresh) {
          scroll = scrollStart(fresh, a.direction, sample);
          if (limitedSwipe) single.start = swipeStart(fresh, limitedSwipe.compare);
        },
        verifyAfterDispatchError: limitedSwipe?.compare ? async () => {
          const first = await observe();
          const checked = await verifySingleSwipe(device, single.start!, limitedSwipe, first, bounded);
          if (!checked.changed) return false;
          single.readback = checked;
          return true;
        } : undefined,
        launch: targetApp => receipts.guardLaunch(targetApp),
      });
      if (result.action === 'goHome') home = result.foregroundApp;
      if (result.action === 'launch' && result.foregroundApp) receipts.expectForeground(result.foregroundApp);
    } catch (error) {
      // Validation failures before beforeSwipe leave the first dispatch
      // available. After that boundary an exception is not a receipt.
      if (limitedSwipe && single.start && !signal.aborted) throw Error('ACTION_OUTCOME_UNKNOWN', { cause: error });
      if (step.kind === 'launch' && error instanceof AppNotForeground) {
        receipts.expectForeground(error.targetApp);
        return { outcome: 'APP_NOT_FOREGROUND', pendingLaunch: { targetApp: error.targetApp, recording, description } };
      }
      if (step.kind === 'input' && reason(error) === 'INPUT_NOT_VERIFIED') {
        return {
          outcome: 'INPUT_NOT_VERIFIED',
          pendingInput: { before: view, field: target!.node, selector: step.selector, text: step.text, recording, description },
        };
      }
      throw error;
    }
    lastSwipePreview = preview;
    lastSwipeView = swipeView;
    // A submit paired with a deferred search is recorded atomically as
    // verifiedSearch once the result is visible, never as a bare submit.
    const tapped = step.kind === 'tap' && target && matchingControls(atDispatch, target.selector)[0];
    if (!(tapped && target && receipts.tapped(atDispatch, tapped, target.selector, ocrQuery)))
      await record(recording);
    if (step.kind === 'input') inputs.verified(view.app, step.selector, step.text);
    return { outcome: 'dispatched', signature, priorLabels, home, scrollStart: scroll };
  }

  return { dispatch };
}
