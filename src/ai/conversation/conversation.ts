import { focusEditor } from '../../execution/focus-editor.js';
import { executeDecisionTap } from '../../execution/executor.js';
import { validFocusedText } from '../../execution/field-safety.js';
import timers from 'node:timers/promises';
import { conversationTools, locationTools } from './tools.js';
import { decisionHint, replyHint } from './prompts.js';
import { conversationContext, type ConversationGuide } from './context.js';
import { AgentTurn, type Decision } from '../loop/turn.js';
import { retryableModelError, retryDelay } from './retry.js';
import { runConversationGraph } from './graph.js';
import type { Decide } from '../loop/protocol.js';
import { conversationLanguage, conversationText, type ConversationTextKey } from './i18n.js';
import { addIconHints, screenControls, topControlAt, normalizedCenter, inspectFrame, verifyDynamicText } from './perception.js';
import { isVerifiedAndroidFrame, sameVerifiedTextSurface, sameVerifiedVisualWindow } from '../../perception/capture.js';
import { visitorDiscovery } from '../../perception/ocr/navigation.js';
import { ScrollTracker } from './scroll-evidence.js';
import { matchesTitlePrefix, requestedTitlePrefix } from './fresh-content.js';
import { ScreenLocator, type LocatorOptions } from './locate.js';
import { ConversationProgress } from './progress.js';
import { inspectToolbar, navigationKind } from './dynamic-navigation.js';
import type { scanIcons } from '../../perception/iconlens.js';
import { accessGate } from './access-gate.js';
import { displayReading, EvidenceNotes, pageLabel, requestedLabels, type SavedEvidence } from './evidence-notes.js';
import { actionTrace, recordDispatch, verifyGoal, type Completion, type FinalProof } from './task-verifier.js';
import { GoalPlanner, planTool } from './goal-plan.js';
import type { CollectedItem } from './item-collection.js';
import { nativeDispatcher, type PendingInput, type PendingLaunch, type SingleSwipe } from './dispatch.js';
import { ActionReceipts } from './action-receipts.js';
import { ActionAcceptance } from './action-acceptance.js';
import { searchRowKey } from './input-evidence.js';
import { executeLocal, foregroundMatches, isRetiredInvocation, localOperation, permitsLocal, requestsHome } from './local.js';
import { assessTap, classifyIntent, constrainIntent, messageReceiptRequirement, permitsTool, type ActionIntent } from './intent.js';
import { activeTaskDevice, checkTaskLock } from '../../skills/readiness.js';
import { continuing, type Continuation } from './continuation.js';
import { deviceCapabilities } from '../../perception/layout/native.js';
import type { Platform } from '../../devices/types.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { executeTextTarget, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { pauseVideoCenter, readVideoPlayer } from '../../features/video/player.js';
import { singleSwipeRequest, unverifiedSwipe, verifySingleSwipe, visibleSwipeItem } from '../../features/video/single-swipe.js';
import {
  executeVerifiedSearch, searchAttemptKey, searchBaseline, searchCropProof, searchField, searchForm,
  searchResultHeader, searchResultMarker, submitButtons,
} from '../../features/search/verified-search.js';
import {
  imageTarget,
  executeImageTarget,
  swipePreviewChanged,
} from '../../perception/image/matching.js';
import {
  isTargetUnavailable, isTransientObservation, readObservation, reason, reportObservationCheck, withObservationChecks,
} from '../../execution/observation.js';
import {
  containsPoint,
  guardObservation,
  hasWrittenValue,
  matchingControls,
  observationId,
  screenAvailable,
  pointInView,
  type Point,
  type Control,
  type StepDevice,
  type Selector,
  type View,
} from '../../execution/step-model.js';

function observe(device: StepDevice, signal: AbortSignal) {
  return readObservation(() => device.snapshot(), signal);
}

type Dialogue = { user: string; assistant?: string; reason?: string };
export type ConversationResult = {
  status: string; reason?: string; answer?: string; modelCalls: number; stopRetry?: boolean; replyRequested?: false;
  items?: CollectedItem[]; partialItems?: CollectedItem[];
  completion?: Completion; evidence?: SavedEvidence[];
  replans?: number;
};
type InputTarget = { app: string; selector: Selector; text: string };
type BlockedAction = {
  action: string;
  outcome: string;
  replacedField?: InputTarget;
};
export const conversationTimeLimitMs = 10 * 60_000;
// A rejected completion may be repaired by a new observation. Never retry
// a user handoff, a safety decision or an unknown dispatch receipt.
const pendingReceipts = new Set(['FINISH_EVIDENCE_REQUIRED', 'APP_NOT_FOREGROUND',
  'INPUT_NOT_VERIFIED', 'SWITCH_STATE_UNVERIFIED', 'SEARCH_RESULTS_UNVERIFIED']);
// Between decisions an app switch or animation can leave the foreground unreadable for seconds.
const screenTransitionDelays = [200, 400, 800, 1600, 2000];
// Settle once after a successful dispatch, before sampling the next page.
// Never extend the lifetime of the screenshot used for the current action.
export function transitionDelay(action: string, label?: string) {
  switch (action) {
    case 'launch_app': case 'open_app_by_name': return 2_000;
    case 'verified_search': return 1_500;
    case 'tap': case 'tap_visual':
      return /^(?:搜索|搜寻|搜尋|查询|查詢|search)(?:\s*(?:按钮|按鈕|button))?$/iu.test(label?.trim() ?? '') ? 1_500 : 500;
    case 'home': return 1_000;
    case 'swipe': return 800;
    case 'back': return 700;
    case 'input_text': case 'input_focused': case 'focus_editor': case 'dismiss_keyboard': return 500;
    default: return 0;
  }
}
const swipeDescriptions: Record<string, ConversationTextKey> = {
  up: 'swipeUp', down: 'swipeDown', left: 'swipeLeft', right: 'swipeRight',
};

export async function runConversation(
  device: StepDevice,
  identity: string,
  platform: Platform,
  dialogue: Dialogue[],
  decide: Decide,
  signal: AbortSignal,
  record: (step: RecordedStep) => Promise<void>,
  progress: (name: string, status: string) => void,
  hasSpace: () => boolean,
  activity?: (description: string) => void,
  useImages = false,
  preview?: (image?: Buffer) => Promise<Buffer | void>,
  recognizeText?: ScreenTextRecognizer,
  options?: LocatorOptions & {
    guidance?: ConversationGuide; initialView?: View; intent?: ActionIntent;
    recordingNavigation?: boolean;
    plannerName?: string; locatorName?: string; detectIcons?: typeof scanIcons;
    detail?: (phase: 'native' | 'ocr' | 'iconLens' | 'location' | 'decision', name: string, elapsedMs: number) => void;
  },
  continuation?: Continuation,
  serviceDeadline?: number,
): Promise<ConversationResult> {
  const now = Date.now();
  const deadline = Math.min(now + conversationTimeLimitMs, serviceDeadline ?? Infinity);
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.ceil(deadline - now)))]);
  const context = dialogue.slice();
  const current = context.at(-1);
  const previous = continuing(current?.user ?? '', context.at(-2)?.reason)
    ? continuation?.previous : undefined;
  if (previous) context[context.length - 1] = { user: previous.request };
  const language = conversationLanguage(context);
  const localizedText = (key: ConversationTextKey, values?: Record<string, string>) => conversationText(language, key, values);
  const plannerName = options?.plannerName ?? localizedText('chatModel');
  const locatorName = options?.locatorName ?? plannerName;
  const request = context.at(-1)?.user ?? '';
  const guidance = options?.guidance;
  if (previous?.review)
    return { status: 'failed', reason: 'RESUME_REVIEW_REQUIRED', modelCalls: 0,
      answer: localizedText('resumeReview'), replyRequested: false };
  if (isRetiredInvocation(request))
    return { status: 'failed', reason: 'UNSUPPORTED_COMMAND', modelCalls: 0 };
  const direct = localOperation(request);
  const homeRequested = !direct && requestsHome(request);
  // Local-only arguments and older commands stay out of the provider history.
  for (let i = context.length - 2; i >= 0; i--)
    if (isRetiredInvocation(context[i].user) || localOperation(context[i].user)) context.splice(i, 1);
  const swipeRequest = !direct ? singleSwipeRequest(request) : undefined;
  const single: SingleSwipe = {};
  const limitedPair = /(?:滑动|滚动|上滑|下滑)[^。；\n]{0,18}最多(?:滑动|滚动)?[2两二]次|\b(?:scroll|swipe)(?: up| down)? (?:at most|no more than) (?:twice|2 times|two times)\b/iu.test(
    request.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, ''));
  const receipts = new ActionReceipts(messageReceiptRequirement(request));
  function checkTime() {
    bounded.throwIfAborted();
    if (Date.now() >= deadline) throw Error('TIME_BUDGET');
  }
  const loop = new AgentTurn(decide, deadline, checkTime);
  let retries = 0;
  let failureCount = 0;
  let rejectedFinish: { reason: string; count: number } | undefined;
  let correctedEarlyFinish = false;
  let pendingDecision: Decision | undefined;
  let iteration = -1;
  const intent = constrainIntent(options?.intent ?? (direct
    ? { observeOnly: false, requested: [] }
    : await classifyIntent(request, loop)), previous?.constraints);
  const acceptance = intent.criteria?.length ? new ActionAcceptance(intent.criteria, request) : undefined;
  const legacyEffects = intent.requested.filter(effect => !intent.criteria?.some(goal => goal.effect === effect));
  const toolbarKind = platform === 'android' && navigationKind(request, intent);
  // Older classifiers can omit the optional display preference. This only
  // affects screenshot processing and never changes device permissions.
  const includeStatusBar = intent.readStatusBar ??
    /状态栏|狀態欄|电量|電量|现在几点|現在幾點|手机信号|手機訊號|\b(?:status bar|battery level|what time is it|signal strength)\b/iu.test(request);
  if (direct && !permitsLocal(direct, intent.observeOnly ? 'observe' : intent.readOnly ? 'read' : 'operate'))
    return { status: 'failed', reason: 'ACTION_NOT_AUTHORIZED', answer: localizedText('actionUnauthorized'), modelCalls: 0 };
  if (platform === 'android') device = withObservationChecks(device, { signal: bounded });
  if (!intent.observeOnly) device = activeTaskDevice(device, platform, bounded, fresh => {
    available(fresh);
    activity?.(localizedText('screenRestored'));
  });
  // Request a local displacement sample only for a quantitative scrolling
  // goal. The request never supplies a measurement or permission to act.
  const measureDistance = platform === 'android' && !intent.observeOnly &&
    /(?:[一二两三四五六七八九十\d]+\s*整?屏(?!幕)|整屏|\d+\s*(?:px|像素)|\b(?:a|one|two|\d+)\s+(?:full\s+)?(?:screens?|viewports?|pixels?)\b)/iu.test(request);
  const dispatcher = nativeDispatcher(device, identity, platform, signal, bounded, record, receipts, swipeRequest, single, measureDistance);
  // Key the duplicate guard by the actual operation, never by inferred goals.
  const attemptedForms = new Map<string, { query: string; submitted: boolean }>();
  let search: { query: string; baseline: ReturnType<typeof searchBaseline>; titles?: string[]; marker?: string } | undefined;
  const rememberSearch = (view: View, field: Control, query: string, submitted: boolean,
    baseline = searchBaseline(view, field)) => {
    attemptedForms.set(searchRowKey(view, field), { query, submitted });
    receipts.inputs.replaceSearch(view, field);
    search = { query, baseline };
  };
  async function verifyCrop(view: View, field: Control, query: string) {
    const start = performance.now();
    activity?.(localizedText('checkingSearchInput'));
    const proof = await searchCropProof(device, view, field, query, bounded, recognizeText);
    options?.detail?.('ocr', localizedText(proof ? 'searchInputMatched' : 'searchInputUnclear'), performance.now() - start);
    return proof;
  }
  let keyboardUnavailable = false;
  const saved = new EvidenceNotes(previous);
  const planner = new GoalPlanner(previous?.goalPlan);
  const trace = actionTrace(previous?.trace, !!previous);
  const scroll = new ScrollTracker();
  const onlyTitle = intent.observeOnly ? requestedTitlePrefix(request) : undefined;
  // Collection records and independent findings have different receipt
  // semantics. Do not offer the former for an explicit finding-only read.
  const findingsOnly = intent.readOnly && /(?:用|使用|通过|调用|仅可|只可|\buse|\busing)\s*save_finding\b/iu.test(request) &&
    !/save_item|(?:不要|不许|不需要|禁止|不可|无需|勿|do not|don't)[^，。,.]{0,12}save_finding/iu.test(request);
  let priorReadings: Set<string> | undefined;
  const readingKey = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
  let wroteState = previous?.wroteState === true;
  function unstartedEffect() {
    if (previous || intent.readOnly || (wroteState && !acceptance?.attempted)) return;
    const effect = acceptance ? acceptance.unstartedEffect : legacyEffects[0];
    if (effect && !intent.forbiddenEffects?.includes(effect)) return effect;
  }
  const notes = saved.notes;
  let pendingFocus: { app: string; window: string; id: string } | undefined;
  let insertion: { identity: string; app: string; window: string; text: string } | undefined;
  let visualMiss: { page: string; point: Point; icon?: Point; preview?: Buffer; tryAlternative: boolean } | undefined;
  const tracker = new ConversationProgress();
  let lastHomeApp: string | undefined;
  let blocker: BlockedAction | undefined;
  const missingDispatches = new Map<string, BlockedAction>();
  function lastMissing() { return [...missingDispatches.values()].at(-1); }
  let labelsBeforeSwipe: Set<string> | undefined;
  let pendingInput: PendingInput | undefined;
  let pendingLaunch: PendingLaunch | undefined;
  let imageIssue: string | undefined;
  const locator = new ScreenLocator(loop, options);
  let captureIssue: string | undefined;
  let captureRetries = 0;
  let emptyFrames = 0;
  let replyIssue: string | undefined;
  let malformedReplies = 0;
  let lastAction = previous?.lastAction;
  let lastSaved = '';
  let resumeNeedsReview = false;
  let gate: ReturnType<typeof accessGate>;
  function available(view: View, lines?: Parameters<typeof accessGate>[1], readback?: View) {
    screenAvailable(view);
    const checked = view.visualEditorInactive === true && lines && readback?.visualEditorInactive !== true
      ? { ...view, visualEditorInactive: false } : view;
    gate = accessGate(checked, lines);
    if (gate) {
      reportObservationCheck('SENSITIVE_OR_BLOCKED_SCREEN', gate === 'login' ? 'ACCESS_GATE_LOGIN' : 'ACCESS_GATE_VERIFICATION');
      throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
    }
  }
  function checkpoint(inFlight = false) {
    if (!continuation) return;
    const state = {
      request, ...saved.snapshot(),
      trace,
      ...(planner.plan && { goalPlan: planner.plan }),
      ...(wroteState && { wroteState: true }),
      lastAction,
      review: inFlight || !!direct || !!single.start || !!acceptance?.attempted ||
        !!pendingInput || receipts.pendingSwitch || !!receipts.inputs.pendingCount,
    };
    const key = JSON.stringify(state);
    if (key === lastSaved) return;
    continuation.save(state);
    resumeNeedsReview = state.review;
    lastSaved = key;
  }
  if (decide.contextBytes === undefined)
    while (context.length > 1 && Buffer.byteLength(JSON.stringify(context)) > 18000) context.shift();
  let inspectTextInApp = '',
    lastDispatch = '';
  function withCriteria(result: ConversationResult): ConversationResult {
    if (!acceptance) return result;
    const criteria = acceptance.summary;
    const completion: Completion = result.completion ?? {
      state: criteria.some(c => c.verified) ? 'partial' : 'unverified', method: 'direct',
    };
    const lines = criteria.map(c => localizedText(c.verified
      ? c.level === 'L4' ? 'criterionReceipt' : 'criterionVerified'
      : c.afterAction ? 'criterionPending' : 'criterionMissing', { condition: c.condition }));
    const answer = result.status === 'succeeded' ? [result.answer] :
      [...lines, result.reason === 'ACTION_NOT_VERIFIED' ? undefined : result.answer];
    if (criteria.some(c => c.effect === 'send' && c.level === 'L3')) answer.push(localizedText('clientOnly'));
    return { ...result, completion: { ...completion, criteria }, answer: answer.filter(Boolean).join('\n') };
  }
  function partial(reason: string, explanation?: string, stopRetry = false): ConversationResult {
    let stop = explanation;
    if (!stop) {
      if (reason === 'TIME_BUDGET') stop = localizedText(resumeNeedsReview ? 'resumeReview' : 'timeLimit');
      else if (reason.startsWith('MODEL_')) stop = localizedText('modelNoAction');
      else if (reason === 'VISUAL_TARGET_UNCLEAR') stop = localizedText('unclearTarget');
      else stop = localizedText('stalled');
      const missing = lastMissing();
      if (missing) stop += localizedText('actionNotDispatched', { action: missing.action });
      else if (blocker && blocker.action !== localizedText('findingAlternateRoute'))
        stop += localizedText('lastAction', { action: blocker.action });
    }
    const items = saved.evidence.map(displayReading);
    if (reason === 'TIME_BUDGET' && search?.titles?.length && !items.length)
      items.push(...search.titles.map(title => title.slice(0, 140)));
    const findings = items.length
      ? localizedText('findings') + items.map((n) => '- ' + n).join('\n') + '\n\n'
      : '';
    return {
      status: 'failed',
      reason,
      replyRequested: false,
      ...(stopRetry && { stopRetry: true }),
      answer: findings + stop,
      ...(saved.items.length ? { partialItems: saved.items } : {}),
      ...(saved.evidence.length ? { evidence: saved.evidence } : {}),
      ...(planner.plan && { replans: planner.plan.replans }),
      modelCalls: loop.modelCalls,
    };
  }
  function confirmInput(view: View, selector: Selector, text: string) {
    missingDispatches.delete(JSON.stringify(['input', view.app, selector, text]));
    const fields = view.controls.filter(c => c.editable && c.enabled && !c.secret);
    if (fields.length !== 1 || !matchingControls(view, selector).includes(fields[0])) return;
    // Some keyboards replace the editable node. Only a verified write to its unique replacement
    // can settle the missed edit; writing to a different, still-existing field cannot.
    for (const [key, { replacedField }] of missingDispatches) {
      if (replacedField?.app === view.app && replacedField.text === text &&
        replacedField.selector.role === selector.role && !matchingControls(view, replacedField.selector).length)
        missingDispatches.delete(key);
    }
  }
  function incompleteLaunch(actual: string) {
    const app = receipts.unconfirmedApp;
    if (app) return partial('APP_NOT_FOREGROUND', localizedText('foregroundUnconfirmed', { app, actual }));
  }
  function unconfirmedAction(view: View, evidence?: Control, ocr?: string) {
    if (receipts.unconfirmedApp) return incompleteLaunch(view.app);
    if (receipts.pendingSwitch) return partial('SWITCH_STATE_UNVERIFIED', localizedText('unverifiedSwitch'));
    if (receipts.inputs.blocksFinish(view, evidence)) {
      const edit = receipts.inputs.pendingSearch;
      if (edit?.submitted) return partial('SEARCH_RESULTS_UNVERIFIED',
        localizedText('resultQueryUnconfirmed', { query: edit.text }).trim());
      return partial('INPUT_NOT_VERIFIED', localizedText('unverifiedInput'));
    }
    if ((acceptance && !acceptance.complete) || receipts.effects.missing(legacyEffects, view.app, ocr))
      return partial('ACTION_NOT_VERIFIED', localizedText('impactMissing'), true);
  }

  async function completed(answer: string, assessment: string, missing: string | undefined,
    current: FinalProof, observationId: string, page: string): Promise<ConversationResult | undefined> {
    let completion: Completion;
    const input = { request, answer, current, observationId, evidence: saved.evidence,
      ...(acceptance && { criteria: acceptance.summary }),
      ...(options?.recordingNavigation && { recordingNavigation: true }),
      trace: { ...trace, replans: planner.plan?.replans ?? 0, possibleStateChange: wroteState } };
    try {
      const needsReview = assessment === 'complete' && (notes.size > 0 || planner.plan);
      completion = await verifyGoal(loop, input, needsReview ? 'review' : assessment, missing, planner.plan?.expected,
        () => progress(localizedText('finish'), 'REVIEW_TRUNCATED_RETRY'));
    } catch (error) {
      checkTime();
      if (['TIME_BUDGET', 'MODEL_CALL_BUDGET', 'MODEL_RETRY_BUDGET'].includes(reason(error))) throw error;
      progress(localizedText('finish'), reason(error));
      completion = { state: 'unverified', method: 'review' };
    }
    if (completion.state !== 'complete') {
      const code = completion.state === 'partial' ? 'GOAL_INCOMPLETE' : 'GOAL_UNVERIFIED';
      const summary = completion.method === 'direct' && (assessment === 'partial' || assessment === 'unverified') ? answer :
        completion.missing || localizedText('goalUnverified');
      if (pendingDecision && !wroteState && !intent.requested.length && !receipts.pendingEvidence && !pendingInput &&
          !single.start && !insertion && !resumeNeedsReview && hasSpace()) {
        let repair;
        try {
          repair = await planner.repair(loop, page, { ...input, completion });
        } catch (error) {
          checkTime();
          if (['TIME_BUDGET', 'MODEL_CALL_BUDGET', 'MODEL_RETRY_BUDGET'].includes(reason(error))) throw error;
          progress(localizedText('replanning'), reason(error));
        }
        if (repair?.resume) {
          // Settle the rejected finish once. The graph must observe again
          // before a new model decision can touch the device.
          pendingDecision.commit({ outcome: code, missing: completion.missing });
          pendingDecision = undefined;
          blocker = { action: localizedText('replanning'), outcome: code };
          checkpoint();
          progress(blocker.action, 'replanned');
          return;
        }
      }
      return { status: 'failed', reason: code, completion, answer: summary,
        replyRequested: false, modelCalls: loop.modelCalls,
        ...(saved.items.length ? { partialItems: saved.items } : {}) };
    }
    return { status: 'succeeded', completion, answer, modelCalls: loop.modelCalls,
      ...(saved.items.length ? { items: saved.items } : {}) };
  }

  async function confirmLaunch(view: View) {
    if (!pendingLaunch || view.app !== pendingLaunch.targetApp) return;
    await record(pendingLaunch.recording);
    progress(localizedText('foregroundVerified', { action: pendingLaunch.description }), 'observed');
    pendingLaunch = undefined;
    blocker = lastMissing();
    tracker.advanced();
    if (!hasSpace()) throw Error('RECORDING_FULL');
  }

  async function recheck(view: View) {
    let fresh = await observe(device, bounded);
    available(fresh);
    if (receipts.inputs.hasResult(fresh) && !receipts.inputs.hasResult(view)) {
      // The result first appeared while the model was deciding.
      view = fresh;
      fresh = await observe(device, bounded);
      available(fresh);
    }
    receipts.observeForeground(fresh.app);
    await confirmLaunch(fresh);
    const switches = receipts.confirmSwitches(fresh);
    for (const { node, selector } of switches) {
      if (!hasSpace()) throw Error('RECORDING_FULL');
      await record(recordStep(fresh, { action: 'check', ...selector }, node));
    }
    receipts.inputs.observe(fresh);
    for (const { query, recordSearch } of receipts.inputs.settle(view, fresh)) {
      if (recordSearch) {
        if (!hasSpace()) throw Error('RECORDING_FULL');
        await record(recordStep(fresh, { action: 'verifiedSearch', query, firstResult: false }));
        if (!hasSpace()) throw Error('RECORDING_FULL');
      }
      progress(localizedText('verifiedResults', { query }), 'observed');
    }
    return { fresh, switches };
  }
  async function run(): Promise<ConversationResult> {
    checkTime();
    checkpoint();
    await checkTaskLock(device, bounded);

    async function observeRound() {
      iteration++;
      if (!hasSpace()) throw Error('RECORDING_FULL');
      activity?.(localizedText(blocker ? 'findingAlternateRoute' : 'observingPhone'));
      const readStart = performance.now();
      let view: View;
      try {
        view = (!iteration && options?.initialView) || single.readback?.view || await readObservation(() => device.snapshot(), bounded, screenTransitionDelays);
      } catch (error) {
        if (swipeRequest && single.start && !single.report && !bounded.aborted &&
          (isTransientObservation(reason(error)) || reason(error) === 'DEVICE_UNAVAILABLE'))
          return { ...unverifiedSwipe(swipeRequest), modelCalls: loop.modelCalls };
        throw error;
      }
      available(view);
      if (previous && !iteration) activity?.(localizedText('resumed'));
      receipts.observeForeground(view.app);
      if (direct) {
        const { kind, ...args } = direct;
        const appName = direct.kind === 'goHome' ? direct.appName : undefined;
        if (appName && !await foregroundMatches(view, appName, device, platform, bounded))
          return { status: 'failed', reason: 'APP_NOT_FOREGROUND', modelCalls: 0,
            answer: localizedText('backgroundTargetMissing', { app: appName }) };
        const step = recordStep(view, kind === 'goHome' ? { action: kind } : { action: kind, ...args });
        checkpoint(true);
        await executeLocal(direct, view, device, platform, bounded, identity, available);
        await record(step);
        const answer = appName ? localizedText('backgroundApp', { app: appName }) : localizedText(kind);
        progress(answer, 'observed');
        return { status: 'succeeded', answer, modelCalls: 0 };
      }
      if (swipeRequest && single.start && !single.report) {
        const checked = single.readback ?? await verifySingleSwipe(device, single.start, swipeRequest, view, bounded);
        single.readback = undefined;
        single.report = checked.result;
        for (const check of checked.checks) {
          if (!hasSpace()) throw Error('RECORDING_FULL');
          await record(check);
        }
        if (swipeRequest.compare) progress(localizedText('verifyingSwipe'), 'observed');
        view = checked.view;
        available(view);
      }
      await scroll.observe(trace, view, device, bounded);
      await confirmLaunch(view);
      let verifiedInput: string | undefined;
      const lastInput = pendingInput;
      if (pendingInput) {
        const { before, field, selector, text, recording, description } = pendingInput;
        const written = hasWrittenValue(before, view, field, selector.label, text);
        receipts.inputs.defer(pendingInput, written);
        if (written) {
          await record(recording);
          progress(localizedText('actionVerified', { action: description }), 'observed');
          verifiedInput = description;
          confirmInput(view, selector, text);
          blocker = lastMissing();
          tracker.advanced();
          if (!hasSpace()) throw Error('RECORDING_FULL');
        }
        pendingInput = undefined;
      }
      let unverifiedInput = receipts.inputs.observe(view);
      let searchResult: { query: string; verified: true; visibleItems?: number } | undefined;
      if (search) {
        const { query, baseline } = search;
        const titles: string[] = [];
        let marker = searchResultMarker(view, baseline, query, titles);
        if (marker && !search.marker) {
          const { fresh } = await recheck(view);
          const checked: string[] = [];
          const latest = searchResultMarker(fresh, baseline, query, checked);
          if (latest === marker && fresh.window === view.window &&
              fresh.windowIdentity === view.windowIdentity) {
            search.marker = marker;
            search.titles = titles.filter(title => checked.includes(title)).slice(0, 12);
            if (search.titles.length)
              progress(localizedText('visibleResults', { count: String(search.titles.length) }), 'observed');
          }
          view = fresh;
          marker = latest;
          unverifiedInput = receipts.inputs.observe(view);
        }
        if (marker && search.marker === marker)
          searchResult = { query, verified: true, visibleItems: search.titles?.length || undefined };
      }
      checkpoint();
      if (tracker.looped(identity, view)) {
        blocker = { action: localizedText('findingAlternateRoute'), outcome: 'NAVIGATION_LOOP' };
        progress(blocker.action, blocker.outcome);
        if (tracker.exhausted) return partial(blocker.outcome);
      }
      const page = observationId(identity, view, { kind: 'check' });
      const visualPoint = visualMiss?.page === page ? visualMiss.point : undefined;
      const token = 't' + (iteration + 1);
      // Relevance ranking changes array order. Include verified label positions
      // for passive questions so the planner can use the native layout directly.
      const nativeControls = screenControls(view, visualPoint, labelsBeforeSwipe, request, intent.readOnly, !!acceptance);
      const { targets, controls, newLabelRefs, tappable } = nativeControls;
      labelsBeforeSwipe = undefined;
      // Give the new item's native evidence the first look. The model can still request an image.
      if (newLabelRefs.length) inspectTextInApp = '';
      const player = platform === 'android' ? readVideoPlayer(view) : undefined;
      const form = !intent.readOnly && !receipts.pendingEvidence &&
        !acceptance?.awaiting && !receipts.effects.missing(legacyEffects, view.app) ? searchForm(view) : undefined;
      const capabilities = deviceCapabilities(device, view);
      const visualFallback = !!view.visualFallback;
      const singleFrame = platform === 'android' && !intent.readOnly && isVerifiedAndroidFrame(view);
      const sendImage = useImages && imageIssue === undefined;
      const locationScope = useImages && capabilities.screenshot && (sendImage || options?.locator)
        ? 'open' as const : undefined;
      // Only the requested description crosses rounds. Resolve it against
      // the new frame in this window, never reuse the previous coordinates.
      const lookup = locator.begin(singleFrame
        ? JSON.stringify([view.app, view.windowIdentity, view.rotation, view.width, view.height]) : page, locationScope);
      const { enabled: canLocate, description: locate } = lookup;
      // A failed screenshot can fall back to fresh controls only if a tree exists.
      if (visualFallback) captureIssue = undefined;
      const useNativeView = captureIssue !== undefined;
      const focused = !intent.readOnly && platform === 'android' && device.focusedInput && !nativeControls.fields.length && !tappable.length &&
        !view.controls.some(c => c.editable || c.secret)
        ? await device.focusedInput.read(view, bounded) : undefined;
      const focusTarget = !intent.readOnly && platform === 'android' && !focused && !view.controls.length &&
        device.focusedInput?.locate && lastAction !== 'focus_editor' && lastAction !== 'input_focused'
        ? await device.focusedInput.locate(view, bounded) : undefined;
      // Focus is the only change expected here. A matching live Android
      // field ID gives stronger evidence than another picture of a keyboard.
      const justFocused = !!pendingFocus && !!focused && pendingFocus.app === view.app &&
        pendingFocus.window === focused.window && parseInt(pendingFocus.id, 16) === Number(focused.fieldId);
      pendingFocus = undefined;
      const inspectScreen = capabilities.screenshot && (includeStatusBar || !!locate || visualFallback ||
        (!justFocused && !tappable.length && !nativeControls.fields.length) || inspectTextInApp === view.app);
      if (options?.detail) {
        const summary = localizedText(visualFallback ? 'noNativeTree' : 'nativeSummary', {
          count: String(controls.length), taps: String(tappable.filter(ref => targets.get(ref)?.node.clickable).length),
          fields: String(nativeControls.fields.length),
        });
        const why = !inspectScreen || useNativeView || visualFallback ? '' : localizedText(
          locate ? 'requestedLookup' : inspectTextInApp === view.app ? 'requestedScreen' : 'noNativeTargets');
        options.detail('native', why ? summary + ' · ' + why : summary, performance.now() - readStart);
      }
      if (insertion && (insertion.app !== view.app || insertion.window !== view.window ||
          (focused && focused.identity !== insertion.identity) || lastAction !== 'input_focused')) insertion = undefined;
      const preferText = inspectScreen && sendImage && !includeStatusBar && !visualFallback && !visualPoint &&
        inspectTextInApp !== view.app && !tracker.repeating;
      let captured;
      const frameStart = performance.now();
      try {
        if (inspectScreen && !useNativeView)
          activity?.(localizedText(!locate && sendImage && !preferText && !visualFallback && !visualPoint
            ? 'readingScreenshot' : 'recognizingScreenText'));
        captured = await inspectFrame(device, identity, view, bounded, {
          inspectScreen, sendImage: sendImage && !locate, preferText, visualPoint, captureIssue, imageIssue, recognizeText, includeStatusBar,
          singleFrame, allowDynamicRead: platform === 'android' && visualFallback && !singleFrame,
          beforeSingleSwipe: !!intent.readOnly && !intent.observeOnly && !!swipeRequest && !single.start,
          afterFinalSwipe: !!intent.readOnly && !!single.start,
          insertedText: insertion?.text,
          navigation: inspectScreen && !locate && !tappable.length &&
            !nativeControls.fields.length && !focused && !focusTarget ? continuation?.navigationAnchors?.(view.app) : undefined,
        });
        captureIssue = undefined;
        captureRetries = 0;
      } catch (error) {
        bounded.throwIfAborted();
        const code = reason(error);
        if (!isTransientObservation(code)) throw error;
        visualMiss = undefined;
        progress(localizedText('readPhone'), code);
        // Never combine a frame with controls from another window.
        // A tab switch may settle the list, then start a new preview.
        // Reobserve from scratch for each transition without repeating the tap.
        reportObservationCheck(code, 'CONVERSATION_FRAME_CAPTURE');
        if (visualFallback || (code === 'STALE_OBSERVATION' && !captureRetries)) {
          await retryDelay(++captureRetries, deadline, bounded);
        } else {
          captureRetries = 0;
          captureIssue = code;
          blocker = { action: localizedText('readPhone'), outcome: code };
        }
        return;
      }
      const { frame, modelFrame, textStatus, screenText, matched } = captured;
      if (screenText.size) available(view, screenText, captured.ocrView);
      receipts.effects.observe(view, [...screenText.values()].map(line => line.text));
      const verifiedOnObservation = acceptance?.observe(view, captured);
      // Independently checked navigation may be offered on a moving feed.
      // No generic coordinates or timeline text can be clicked.
      const discover = !captured.singleFrame && !intent.observeOnly && captured.ocrView && /发现|發現|discover/i.test(request)
        ? await visitorDiscovery(device, view, captured.ocrView, bounded, recognizeText).catch(() => {
          bounded.throwIfAborted();
          return undefined;
        }) : undefined;
      const tabRef = discover ? 'nav1' : undefined;
      if (tabRef && discover) {
        const { x, y, text } = discover;
        screenText.set(tabRef, { x, y, text });
      }
      if (captured.ocrImage || (inspectScreen && !useNativeView && textStatus === 'SCREEN_TEXT_UNAVAILABLE'))
        options?.detail?.('ocr', localizedText(textStatus === 'SCREEN_TEXT_UNAVAILABLE' ? 'ocrFailed' : 'ocrSummary', {
          count: String(screenText.size), matches: String(matched.size),
        }), performance.now() - frameStart);
      const locationStart = performance.now();
      if (!captured.dynamicRead && locate && captured.ocrImage) activity?.(localizedText('modelLocating', { model: locatorName }));
      const location = !captured.dynamicRead && locate && captured.ocrImage
        ? await locator.resolve(lookup, captured.ocrImage, view, nativeControls.icons, bounded, captured.recognition, captured.singleFrame) : undefined;
      if (location) options?.detail?.('location', localizedText(location.target ? 'locationHit' :
        location.status === 'LOCATOR_UNAVAILABLE' ? 'locationFailed' : 'locationMiss', { model: locatorName }),
        performance.now() - locationStart);
      if (location?.target) matched.set(location.ref, location.target);
      const locationStatus = location?.status;
      const iconStart = performance.now();
      const dynamicKind = captured.dynamicRead && !tabRef && toolbarKind;
      if (dynamicKind && process.env.OMU_ICONLENS_PYTHON) activity?.(localizedText('readingIcons'));
      const inspected = dynamicKind
        ? await inspectToolbar(device, view, captured, dynamicKind, bounded, options?.detectIcons) : undefined;
      const toolbar = inspected?.target;
      const navigationRef = toolbar?.ref ?? tabRef;
      // An icon can be the only usable target on a text-free screen.
      const iconOnly = captured.singleFrame && !frame && !captured.readable && !matched.size
        ? await addIconHints(captured, bounded, options?.detectIcons) : undefined;
      // A planner can reject images while a separate locator still accepts
      // them. Keep the checked frame available for a read-only lookup.
      const noEvidence = visualFallback && !frame && !captured.readable && !matched.size && !tabRef;
      const systemHome = homeRequested && capabilities.home && permitsTool(intent, 'home') &&
        (captured.singleFrame || (captured.ocrView && sameVerifiedVisualWindow(view, captured.ocrView)));
      const lookupOnly = !captured.dynamicRead && noEvidence && canLocate && !locate && !!captured.ocrImage;
      if (noEvidence && !systemHome && !lookupOnly && (!locationStatus || !sendImage)) {
        if (captured.singleFrame && ++emptyFrames <= 2) {
          await retryDelay(emptyFrames + 2, deadline, bounded);
          return;
        }
        return partial('SCREEN_TEXT_UNAVAILABLE', localizedText('noVisualEvidence'), true);
      }
      emptyFrames = 0;
      if (inspected || (!captured.dynamicRead && !noEvidence && (captured.ocrImage || frame))) {
        if (!inspected && process.env.OMU_ICONLENS_PYTHON) activity?.(localizedText('readingIcons'));
        const scan = inspected?.scan ?? iconOnly ?? await addIconHints(captured, bounded, options?.detectIcons);
        if (scan && options?.detail) {
          const status = ({
            ok: 'iconSummary', disabled: 'iconsDisabled', unavailable: 'iconsFailed', busy: 'iconsBusy',
          } as const)[scan.iconStatus];
          const summary = localizedText(status, { count: String(scan.detected), offered: String(scan.offered) });
          const samples = [...new Set([...matched.values()].filter(item => item.iconLens &&
            /^[\w-]{1,32}$/.test(item.label)).map(item => item.label))].slice(0, 3);
          options.detail('iconLens', [summary, ...samples].join(' · '), performance.now() - iconStart);
        }
      }
      // Explicit inspection is scoped to one observation. A later page with
      // readable native labels should not inherit a slow OCR pass.
      inspectTextInApp = '';
      const { native, pixels, changed, unchanged } = await tracker.observe(identity, view, captured, preview);
      if (changed) failureCount = 0;
      if (tracker.stalled || unchanged >= 12) {
        progress(localizedText('findingAlternateRoute'), 'NO_PROGRESS');
        const explanation = captured.dynamicRead && !navigationRef && !systemHome && !captured.stableForSwipe
          ? localizedText('movingScreenStalled') : undefined;
        return unconfirmedAction(view) ?? partial('NO_PROGRESS', explanation, true);
      }
      const icons = nativeControls.icons;
      const centers = [...icons.values()];
      const missedIcon = visualMiss?.icon;
      const sameIcon = missedIcon && centers.some(p => p.x === missedIcon.x && p.y === missedIcon.y);
      // A playing video can change completely behind a stationary toolbar.
      const tryAlternative = visualMiss?.tryAlternative && visualMiss.page === page && frame &&
        (sameIcon || (pixels && !swipePreviewChanged(visualMiss.preview, pixels)));
      const observation = {
        app: view.app,
        recordingNavigation: options?.recordingNavigation || undefined,
        dynamicRead: captured.dynamicRead || undefined,
        visualFallback: visualFallback || undefined,
        singleFrame: captured.singleFrame || undefined,
        visualMotion: captured.singleFrame ? undefined : view.visualMotion,
        resumed: previous && { lastAction: previous.lastAction },
        lastScroll: trace.recent.at(-1)?.scroll,
        observeOnly: intent.observeOnly || undefined,
        readOnly: intent.readOnly || undefined,
        forbiddenEffects: intent.forbiddenEffects,
        unconfirmedApp: receipts.unconfirmedApp,
        singleSwipe: swipeRequest ? { remaining: single.start ? 0 : 1, readback: single.report?.answer } : undefined,
        verifiedInput,
        visibleEditor: focusTarget?.point,
        focusedEditor: focused && { cursor: focused.cursor, focusConfirmed: justFocused || undefined },
        lastInserted: insertion?.text,
        unverifiedInput: unverifiedInput || undefined,
        searchResult,
        appTitle: view.controls
          .find((n) => n.role === 'XCUIElementTypeApplication')
          ?.labels[0]?.slice(0, 140),
        controls,
        videoPlayer: player ? { title: player.title.slice(0, 140), state: player.state, evidence: player.evidence } : undefined,
        newLabelRefs: newLabelRefs.length ? newLabelRefs : undefined,
        freshNativeRefs: trace.recent.at(-1)?.scroll
          ? controls.filter(c => scroll.isNewReading(trace, view, targets.get(c.ref)?.node.labels[0] ?? '')).map(c => c.ref)
          : undefined,
        observationId: token,
        textStatus,
        // Repeated text is useful for understanding a list (for example the
        // same query in the search box and several titles). It has no ref.
        repeatedText: captured.repeatedText,
        locationStatus,
        visualIconCenters: !captured.dynamicRead && (frame || canLocate) && centers.length ? centers.map(normalizedCenter) : undefined,
        screenText: [
          ...[...matched].map(([ref, { label, x, y, located, iconLens }]) =>
            ({ ref, text: label, x, y, source: iconLens ? 'iconLens' : located ? 'located' : 'matchedIcon' })),
          ...[...screenText].map(([ref, line]) => ({
            ref, ...line,
            ...(captured.cardHints.has(ref) && { titleAbove: captured.cardHints.get(ref) }),
            ...(captured.verifyRows && priorReadings?.has(readingKey(line.text)) && { seenBeforeSwipe: true }),
          })),
        ],
      };
      const decision = {
        tryAlternative: !!tryAlternative, capabilities, swipeRequest, player: !!player,
        focusEditor: !!focusTarget, focusedInput: !!focused && !insertion,
        form: !!form, sendImage, inspectScreen, useNativeView, swipeSpent: !!single.start,
      };
      const wrapUp = !!searchResult && deadline - Date.now() <= Math.min(30_000, (deadline - now) / 4);
      const offered = conversationTools(token, platform, nativeControls, captured, decision);
      if (onlyTitle) {
        const finding = offered.find(t => t.function.name === 'save_finding');
        const target = finding?.function.parameters.properties.target;
        if (finding && target?.type === 'string' && target.enum) {
          const matches = target.enum.filter(ref => matchesTitlePrefix(
            targets.get(ref)?.node.labels[0] ?? screenText.get(ref)?.text ?? '', onlyTitle));
          if (!matches.length) offered.splice(offered.indexOf(finding), 1);
          else {
            target.enum = matches;
            delete finding.function.parameters.properties.also;
          }
        }
      }
      if (navigationRef) {
        const target = offered.find(t => t.function.name === 'tap')?.function.parameters.properties.target;
        if (target?.type === 'string') target.enum = [navigationRef];
      }
      const modelTools = locationTools(token, offered, locationScope,
        canLocate && !locate && !useNativeView && !tryAlternative, location?.ref).filter(({ function: { name } }) => {
        if (!permitsTool(intent, name)) return false;
        if ((onlyTitle || findingsOnly) && name === 'save_item') return false;
        if (name === 'swipe' && limitedPair && trace.counts.swipe >= 2) return false;
        if (name === 'home' && systemHome && !wrapUp) return true;
        if (captured.dynamicRead && !(navigationRef && name === 'tap') && !(name === 'swipe' && captured.stableForSwipe) &&
            !['save_finding', 'save_item', 'wait', 'stop_task', 'finish'].includes(name))
          return false;
        if (noEvidence) return ['inspect_screen', 'wait', 'stop_task', 'locate'].includes(name);
        if (wrapUp) return ['finish', 'finish_visual', 'save_item', 'save_finding', 'stop_task'].includes(name);
        return !keyboardUnavailable || name !== 'dismiss_keyboard';
      });
      if (!noEvidence && !planner.plan && !iteration && !acceptance) modelTools.push(planTool(token));
      if (!intent.readOnly && intent.criteria?.some(c => c.effect === 'state')) {
        for (const { function: fn } of modelTools) {
          if (fn.name === 'tap' || fn.name === 'tap_visual')
            fn.parameters.properties.change = { type: 'string', enum: ['state'] };
        }
      }
      if (acceptance?.awaiting) {
        for (const { function: fn } of modelTools) {
          if (!['finish', 'finish_visual'].includes(fn.name))
            fn.parameters.properties.resultRef = { type: 'string', pattern: '^[nv][0-9]{1,4}$' };
          if ((frame && fn.name === 'wait') ||
              (captured.repeatedText?.length && ['wait', 'finish', 'tap', 'tap_visual'].includes(fn.name))) {
            fn.parameters.properties.resultX = { type: 'number', minimum: 0, maximum: 1 };
            fn.parameters.properties.resultY = { type: 'number', minimum: 0, maximum: 1 };
          }
        }
      }
      const nextDecision = tracker.recoveryHint ?? (!searchResult && tracker.repeating
        ? 'Repeated navigation without a change. Reassess the request and available evidence before acting again.'
        : decisionHint({ ...decision, unchanged, blocker, visualPoint: !!visualPoint, verifiedSearch: !!searchResult, wrapUp }));
      const metadata = {
        dialogue: context,
        ...(guidance && { guidance: { name: guidance.name, markdown: guidance.markdown } }),
        platform,
        unchangedAfterActions: unchanged || undefined,
        savedNotes: saved.promptNotes(),
        unstartedEffect: unstartedEffect(),
        ...(acceptance && { criteria: acceptance.context, awaitingResult: acceptance.awaiting,
          checkingDraft: acceptance.hasDraftEcho || undefined }),
        ...(planner.plan && { goalPlan: planner.plan }),
        lastBlocker: blocker && { action: blocker.action, outcome: blocker.outcome },
        modelReplyHint: replyHint(replyIssue),
        nextDecision,
      };
      return { round: {
        view, frame, observation, metadata, modelTools, modelFrame, token, lookupPage: lookup.page,
        targets, lastInput, verifiedInput, verifiedOnObservation, tryAlternative, screenText, matched,
        form, icons, focusTarget, focused, player, captured, native, page, pixels, tappable, sendImage, wrapUp, discover, tabRef, toolbar,
      } };
    }
    type Round = Extract<Awaited<ReturnType<typeof observeRound>>, { round: unknown }>['round'];

    async function decideRound({ frame, observation, metadata, modelTools, modelFrame, token, wrapUp }: Round) {
      const started = performance.now();
      activity?.(localizedText(wrapUp ? 'summarizingResults' :
        frame ? 'modelObserving' : 'choosingNextStep', { model: plannerName }));
      let response;
      try {
        response = await loop.nextProjected((history, limit, previous) =>
          conversationContext(observation, metadata, modelTools, history, limit,
            modelFrame && { ...modelFrame, text: 'Current phone screenshot for ' + token }, previous));
      } catch (error) {
        bounded.throwIfAborted();
        const code = reason(error);
        if (modelFrame && code === 'CONTEXT_BUDGET') {
          // Reobserve for OCR. Never offer visual tools with a missing image.
          imageIssue = 'The screenshot exceeds the model context window.';
          progress(localizedText('imageTooLarge'), 'observed');
          return;
        }
        if (retryableModelError(code)) {
          progress(localizedText('readingModelReply'), code);
          replyIssue = code;
          if (['MODEL_INVALID_JSON', 'MODEL_REPLY_TRUNCATED', 'MODEL_INVALID_TOOL_CALL', 'MODEL_TOOL_CALL_REQUIRED'].includes(code))
            malformedReplies++;
          throw error;
        }
        if (!frame || !['MODEL_HTTP_400', 'MODEL_HTTP_415', 'MODEL_HTTP_422'].includes(code))
          throw error;
        imageIssue = 'The endpoint rejected image input.';
        progress(localizedText('imageRejected'), 'observed');
        return;
      }
      replyIssue = undefined;
      malformedReplies = 0;
      options?.detail?.('decision', localizedText(frame ? 'visualDecision' : 'textDecision', { model: plannerName }),
        performance.now() - started);
      checkTime();
      pendingDecision = response.decision;
      return { choice: pendingDecision, reply: pendingDecision.reply, visible: response.prompt.screen };
    }
    type Selection = NonNullable<Awaited<ReturnType<typeof decideRound>>>;

    async function act(round: Round, { choice, reply, visible }: Selection): Promise<ConversationResult | undefined> {
      let { view } = round;
      const {
        frame, targets, lastInput, verifiedInput, tryAlternative, screenText, matched,
        form, icons, focusTarget, focused, player, captured, native, page, pixels, tappable, sendImage,
      } = round;
      const { name } = choice;
      if (reply.tool_calls.length === 1 && !permitsTool(intent, name))
        return partial('ACTION_NOT_AUTHORIZED', localizedText('actionUnauthorized'), true);
      const ending = !!reply && (!reply.tool_calls.length ||
        (reply.tool_calls.length === 1 && ['finish', 'finish_visual'].includes(name)));
      const a = choice.args;
      if (!choice.rejected && name === 'plan_goal') {
        planner.plan = { objectives: a.objectives.trim(), strategy: a.strategy.trim(), expected: a.expected, replans: 0 };
        trace.initialPlan = { expected: a.expected };
        choice.commit({ outcome: 'planned' });
        pendingDecision = undefined;
        checkpoint();
        progress(localizedText('planning'), 'planned');
        return;
      }
      // Share the normal finish read with any outstanding checks. Before
      // navigating away, retain proof of a completed intermediate result.
      const mayLeave = !choice.rejected && !['wait', 'stop_task', 'inspect_screen', 'read_screen_text', 'locate', 'save_finding', 'save_item'].includes(name);
      const launchTarget = receipts.unconfirmedApp;
      const cited = targets.get(a.evidence);
      const awaitingSwitch = cited && receipts.waitingForSwitch(view, cited.node);
      const ref = a.resultRef ?? a.evidence;
      const proof = acceptance?.canCheck && !choice.rejected && !captured.dynamicRead ? {
        node: visible.controls.some(c => c.ref === ref) ? targets.get(ref)?.node : undefined,
        line: visible.screenText.some(c => c.ref === ref) ? screenText.get(ref) : undefined,
        point: name === 'finish_visual' ? { x: a.x, y: a.y } :
          a.resultX !== undefined && a.resultY !== undefined ? { x: a.resultX, y: a.resultY } : undefined,
      } : undefined;
      // Reuse the existing read before leaving when the model proceeds
      // without a citation. A bad explicit citation cannot use this fallback.
      const checkingResult = proof && !(name === 'wait' && acceptance?.hasDraftEcho) && (proof.node || proof.line || proof.point ||
        (mayLeave && acceptance?.checkingGraphic && captured.ocrImage) ||
        (mayLeave && acceptance?.hasDraftEcho && (!ref || ref === 'foreground') &&
          a.resultX === undefined && a.resultY === undefined));
      const checked = checkingResult || (ending && receipts.pendingEvidence) ||
        (mayLeave && (receipts.pendingSwitch || receipts.inputs.hasResult(view)))
          ? await recheck(view) : undefined;
      const finishView = checked?.fresh;
      let verifiedNow = false;
      if (acceptance && proof && checkingResult && finishView) {
        const reread = captured.ocrImage || proof.point ? await inspectFrame(device, identity, finishView, bounded, {
          inspectScreen: true, sendImage: false, recognizeText, includeStatusBar,
          singleFrame: isVerifiedAndroidFrame(finishView),
        }) : undefined;
        if (reread) available(finishView, reread.screenText, reread.ocrView);
        const verified = await acceptance.verify(view, captured, proof, finishView, reread);
        verifiedNow = verified === true;
      }
      // Old results predate this request. Correct a premature finish
      // once at the start, or when this decision just proved a preceding
      // occurrence. Never reopen a pending or possibly dispatched write.
      const outstanding = ending && unstartedEffect();
      if (outstanding && acceptance && !receipts.pendingEvidence && !pendingInput && !insertion &&
          (verifiedNow || round.verifiedOnObservation || (!wroteState && !correctedEarlyFinish && !resumeNeedsReview)) &&
          !a.missing && (!reply.tool_calls.length || (!choice.rejected && ['complete', 'review'].includes(a.completion)))) {
        correctedEarlyFinish = true;
        blocker = { action: localizedText('finish'), outcome: 'ACTION_NOT_STARTED' };
        choice.commit({ outcome: blocker.outcome, unstartedEffect: outstanding });
        pendingDecision = undefined;
        progress(blocker.action, blocker.outcome);
        return;
      }
      if (acceptance?.awaiting && mayLeave && !ending && name !== 'tap' && name !== 'tap_visual')
        return partial('ACTION_NOT_VERIFIED', localizedText('effectPending'), true);
      // Once a subsequent action can be recorded the launch slot has expired.
      if (!ending && (mayLeave || name === 'wait')) pendingLaunch = undefined;
      if (ending && receipts.unconfirmedApp) return incompleteLaunch(finishView?.app ?? view.app)!;
      const lateWrite = finishView && lastInput && !verifiedInput &&
        hasWrittenValue(lastInput.before, finishView, lastInput.field, lastInput.selector.label, lastInput.text);
      if (lateWrite && lastInput && finishView && !receipts.inputs.pendingSearch) {
        await record(lastInput.recording);
        progress(localizedText('actionVerified', { action: lastInput.description }), 'observed');
        confirmInput(finishView, lastInput.selector, lastInput.text);
        if (!hasSpace()) throw Error('RECORDING_FULL');
      }
      // A delayed foreground change or switch transition is the expected
      // difference. Rebind only that proof, never a stale reference or image.
      if (finishView && name === 'finish') {
        if (a.evidence === 'foreground' && launchTarget === finishView.app) view = finishView;
        const updated = lateWrite && lastInput && cited && matchingControls(view, lastInput.selector).includes(cited.node);
        if (cited && ((awaitingSwitch && !receipts.pendingSwitch) || updated)) {
          const [node, other] = matchingControls(finishView, cited.selector);
          if (node && !other && ((awaitingSwitch && node.checked !== cited.node.checked) ||
              (updated && node.value === lastInput?.text))) {
            targets.set(a.evidence, { node, selector: cited.selector });
            view = finishView;
          }
        }
      }
      if (!reply.tool_calls.length) return unconfirmedAction(finishView ?? view) ?? partial('FINISH_EVIDENCE_REQUIRED');
      let outcome = choice.rejected;
      if (name === 'swipe' && swipeRequest && single.start && outcome === 'TOOL_UNAVAILABLE')
        outcome = 'SWIPE_LIMIT_REACHED';
      let description = name, dispatchKey = 'action';
      let verifiedPause: { tapped: boolean; evidence: string } | undefined;
      let attemptedInput: InputTarget | undefined;
      let commitWrite: (() => void) | undefined;
      let tappedLabel: string | undefined;
      let directTap = false;
      if (tryAlternative && visualMiss) visualMiss.tryAlternative = false;
      if (!outcome) {
        if (name === 'swipe') dispatchKey = a.direction;
        const target = targets.get(a.target || a.evidence);
        const visual = screenText.get(a.target || a.evidence);
        const known = name === 'tap' ? matched.get(a.target) : undefined;
        if (name === 'input_text' && target) {
          attemptedInput = { app: view.app, selector: target.selector, text: a.text };
          dispatchKey = JSON.stringify(['input', view.app, target.selector, a.text]);
        }
        const requestedPoint = known ?? { x: a.x, y: a.y };
        const hit = name === 'tap_visual' || known?.located ? topControlAt(view, requestedPoint) : undefined;
        const icon = hit && icons.get(hit);
        const visualTarget = icon ?? requestedPoint;
        const editor = searchField(view);
        const formReceipt = editor && attemptedForms.get(searchRowKey(view, editor));
        const queryEdit = receipts.inputs.pendingSearchFor(view.app, formReceipt?.query);
        const pending = queryEdit ? { app: queryEdit.before.app, query: queryEdit.text, submitted: queryEdit.submitted }
          : formReceipt && { app: view.app, ...formReceipt };
        let queryView: View | undefined;
        let queryButton: Control | undefined;
        let ocrQuery: string | undefined;
        let checkTarget = available;
        if (name === 'tap' || name === 'tap_visual' || (name === 'back' && target)) {
          const point = name === 'tap_visual' ? visualTarget : visual ?? known;
          const control = target?.node ?? (point && topControlAt(view, point));
          if (control && !control.secret && !control.editable) tappedLabel = control.labels[0];
          const labels: string[] = [];
          if (known?.label || a.label) labels.push(known?.label ?? a.label);
          // A unique live OCR centre can bind a coordinate tap. Model hints
          // and ambiguous nearby labels can veto it, never establish a write.
          const nearby = point && !visual ? [...screenText.values()].filter(line => !line.statusBar &&
            Math.abs(line.x - point.x) <= .01 && Math.abs(line.y - point.y) <= .01) : [];
          for (const line of nearby) labels.push(line.text);
          const observedLabel = visual?.text ?? (acceptance && nearby.length === 1 ? nearby[0].text : undefined);
          const policy = assessTap(intent, control, observedLabel, labels, view, point);
          directTap = captured.singleFrame;
          if (!policy.allowed || (a.change === 'state' && policy.risks.length > 0)) {
            progress(description, 'ACTION_NOT_AUTHORIZED');
            return partial('ACTION_NOT_AUTHORIZED', localizedText('actionUnauthorized'), true);
          }
          if (acceptance && (policy.write || acceptance.awaiting || a.change)) {
            if (policy.risks.some(effect => intent.requested.includes(effect) && !policy.effects.includes(effect)))
              return partial('ACTION_NOT_VERIFIED', localizedText('impactMissing'), true);
            const b = control?.bounds;
            const location = point ?? (b && { x: (b.x + b.width / 2) / view.width, y: (b.y + b.height / 2) / view.height });
            const commit = location && acceptance.prepare(view, captured, {
              node: control, label: observedLabel ?? tappedLabel, point: location, effects: policy.effects,
              stateChange: a.change === 'state',
            });
            if (commit === 'blocked') return partial('ACTION_NOT_VERIFIED', localizedText('effectPending'), true);
            if (commit) commitWrite = () => commit(trace.total);
          }
          if (policy.write && !commitWrite) commitWrite = receipts.effects.prepare(view, policy.effects,
            [...screenText.values()].map(line => line.text));
          if (target && (intent.readOnly || intent.forbiddenEffects?.length)) checkTarget = fresh => {
            available(fresh);
            const [current, other] = matchingControls(fresh, target.selector);
            if (current && !other && !assessTap(intent, current, undefined, labels, fresh).allowed)
              throw Error('ACTION_NOT_AUTHORIZED');
          };
        }
        const resultHeader = search?.marker && searchResultHeader(view, search.baseline, search.query);
        if (pending || resultHeader) {
          const field = editor || resultHeader;
          const buttons = field && submitButtons(view, field);
          const submit = buttons && buttons.length === 1 && buttons[0];
          const point = name === 'tap_visual' ? visualTarget : name === 'tap' ? visual ?? known : undefined;
          if (submit && ((name === 'tap' && target?.node === submit) ||
            (point && containsPoint(submit.bounds, pointInView(view, point))))) {
            if (pending?.submitted || resultHeader) outcome = 'INPUT_ALREADY_ATTEMPTED';
            if (!outcome && pending && field) {
              const proof = !field.value && queryEdit && queryEdit.before.windowIdentity === view.windowIdentity &&
                queryEdit.field.id === field.id && searchRowKey(queryEdit.before, queryEdit.field) === searchRowKey(view, field)
                ? await verifyCrop(view, field, pending.query) : undefined;
              if (proof) ocrQuery = pending.query;
              const validateTap = checkTarget;
              checkTarget = fresh => {
                validateTap(fresh);
                queryView = fresh.app === pending.app ? fresh : undefined;
                const input = queryView && searchField(queryView);
                const buttons = input && submitButtons(fresh, input);
                if (!input || buttons?.length !== 1 || (input.value !== pending.query && !proof?.(fresh, input)))
                  throw Error('SEARCH_NOT_SUBMITTED');
                queryButton = buttons[0];
              };
            }
          }
        }
        const deferVisualSubmit = () => queryView && queryButton && receipts.inputs.selected(queryView, queryButton, ocrQuery);
        if (ending) {
          const fresh = finishView ?? view;
          const hits = target && matchingControls(fresh, target.selector);
          const unmet = unconfirmedAction(fresh, hits?.length === 1 ? hits[0] : undefined,
            name === 'finish' ? visual?.text : undefined);
          if (unmet) return unmet;
          // A failed exploratory navigation is feedback for the model. It
          // cannot invalidate a later, independently observed answer.
          const missingEdit = [...missingDispatches.values()].find(item => item.replacedField);
          if (missingEdit) return partial(missingEdit.outcome);
        }
        if (name === 'locate') description = localizedText('locateTarget');
        else if (name === 'inspect_screen') description = localizedText('inspect');
        else if (name === 'save_finding' || name === 'save_item') description = localizedText('savingFinding');
        else if (name === 'pause_video_center') description = localizedText('pauseVideoCenter');
        else if (name === 'verified_search') description = localizedText('verifySearch', { query: a.query });
        else if (known || name === 'tap_visual')
          description = localizedText(known?.iconLens ? 'tapIcon' : 'tapVisual', { label: known?.label ?? a.label.trim().slice(0, 48) });
        else if (name === 'finish_visual') description = localizedText('verifyScreen');
        else if (name === 'read_screen_text') description = localizedText('readScreenText');
        else if (name === 'tap' && visual)
          description = localizedText('tapScreenText', { label: visual.text.slice(0, 48) });
        else if (name === 'focus_editor') description = localizedText('focusEditor');
        else if (name === 'input_text' || name === 'input_focused') description = localizedText('inputText', { text: a.text.slice(0, 64) });
        else if (target && (name === 'tap' || name === 'back'))
          description = localizedText(name, { label: (target.node.labels[0] || target.node.id).slice(0, 48) });
        else if (name === 'launch_app') description = localizedText('launch', { app: a.app });
        else if (name === 'open_app_by_name') description = localizedText('launch', { app: a.name });
        else if (name === 'home') description = localizedText('home');
        else if (name === 'dismiss_keyboard') description = localizedText('dismissKeyboard');
        else if (name === 'swipe') description = localizedText(swipeDescriptions[a.direction]);
        else if (name === 'finish') description = localizedText('finish');
        else if (name === 'stop_task') description = localizedText('stopTask');
        else if (name === 'wait') description = localizedText('wait');
        activity?.(description);
        // Compound operations own their dispatches. Native commands mark
        // themselves in flight only after the live lock and target checks.
        if (mayLeave && !ending && (name === 'verified_search' || name === 'pause_video_center' ||
            name === 'tap_visual' || known || (name === 'tap' && visual))) checkpoint(true);
        try {
          if (outcome || (name === 'input_text' && editor && target?.node === editor &&
              formReceipt && searchAttemptKey(formReceipt.query) === searchAttemptKey(a.text) && editor.value !== a.text)) {
            outcome = 'INPUT_ALREADY_ATTEMPTED';
          } else if (name === 'focus_editor' && focusTarget) {
            checkpoint(true);
            await focusEditor(device, identity, view, focusTarget, bounded);
            pendingFocus = { app: view.app, id: focusTarget.id, window: focusTarget.window };
            const command = { action: 'focusEditor', id: focusTarget.id, window: focusTarget.window };
            await record(recordStep(view, command));
            lastDispatch = JSON.stringify([view.app, command]);
            outcome = 'dispatched';
          } else if (name === 'input_focused' && focused && device.focusedInput) {
            if (!validFocusedText(a.text)) throw Error('INVALID_INPUT_TEXT');
            const fresh = captured.singleFrame ? view : await observe(device, bounded);
            if (!captured.singleFrame) guardObservation(identity, view, { kind: 'check' }, checkTarget)(fresh);
            checkpoint(true);
            await device.focusedInput.insert(fresh, focused, a.text, bounded);
            const { window, fieldId, inputType, cursor } = focused;
            const command = { action: 'inputFocused', window, fieldId, inputType, cursor, text: a.text };
            await record(recordStep(fresh, command));
            insertion = { identity: focused.identity, app: view.app, window, text: a.text };
            lastDispatch = JSON.stringify([view.app, command]);
            outcome = 'dispatched';
          } else if (name === 'save_finding' || name === 'save_item') {
            const refs = [a.target, ...(a.also ?? []), ...(a.details ?? []), ...(a.reviews ?? [])];
            if (new Set(refs).size !== refs.length) throw Error('INVALID_ARGUMENTS');
            const usesOCR = refs.some(ref => screenText.has(ref));
            const reread = usesOCR && !captured.dynamicRead && !captured.singleFrame ? await inspectFrame(device, identity, view, bounded, {
              inspectScreen: true, sendImage: false, recognizeText, includeStatusBar,
            }) : undefined;
            const fresh = captured.singleFrame ? view : reread?.ocrView ?? await observe(device, bounded);
            available(fresh, captured.singleFrame ? screenText : reread?.screenText, view);
            const checkedText = captured.singleFrame ? screenText : captured.dynamicRead
              ? await verifyDynamicText(device, captured, fresh, refs, bounded, recognizeText)
              : reread?.screenText;
            // Dynamic readings above are all OCR. Bind their recording to
            // the newly verified frame, without rebinding any native refs.
            const source = captured.dynamicRead ? fresh : view;
            // Validate the entire group before committing even the first row.
            // Separate labels must keep separate IDs for later verification.
            const readings = name === 'save_item'
              ? [saved.read(identity, source, fresh, refs, targets, screenText, checkedText, a.details?.length ?? 0)]
              : refs.map(ref => saved.read(identity, source, fresh, [ref], targets, screenText, checkedText));
            outcome = 'NO_PROGRESS';
            for (const reading of readings) {
              const { detailCount } = reading;
              if (saved.verified(reading, detailCount)) continue;
              for (const step of reading.steps) {
                if (!hasSpace()) throw Error('RECORDING_FULL');
                await record(step);
              }
              const savedId = saved.save(reading, detailCount, trace.total);
              if (savedId) {
                (trace.savedBy ??= {})[savedId] = name;
                if (reading.subjectKind) (trace.subjectKinds ??= {})[savedId] = reading.subjectKind;
                else if (trace.subjectKinds) delete trace.subjectKinds[savedId];
                scroll.link(trace, savedId, reading.fields[0]);
              }
              tracker.advanced();
              outcome = 'observed';
            }
          } else if (name === 'locate') {
            locator.request(round.lookupPage, a.description.trim());
            outcome = 'observed';
          } else if (name === 'read_screen_text' || name === 'inspect_screen') {
            inspectTextInApp = view.app;
            outcome = 'observed';
          } else if (name === 'verified_search' && form) {
            if (!validFocusedText(a.query)) throw Error('INVALID_INPUT_TEXT');
            const key = searchRowKey(view, form.field);
            if ((formReceipt && searchAttemptKey(formReceipt.query) === searchAttemptKey(a.query)) ||
                receipts.inputs.attempted(view.app, form.field, a.query)) outcome = 'INPUT_ALREADY_ATTEMPTED';
            else {
              const request = { query: a.query, firstResult: false };
              const evidence = await executeVerifiedSearch(device, identity, view, request, bounded, {
                available, verifyCrop,
                sent(submitted, baseline) {
                  rememberSearch(view, form.field, a.query, submitted, baseline);
                  lastDispatch = JSON.stringify([key, submitted ? 'submit' : 'edit']);
                },
              });
              if ('reason' in evidence) outcome = evidence.reason;
              else {
                confirmInput(view, form.input, evidence.query);
                await record(recordStep(view, { action: 'verifiedSearch', ...request }));
                lastDispatch = JSON.stringify([view.app, 'verifiedSearch', evidence.query]);
                outcome = 'dispatched';
              }
            }
          } else if (name === 'pause_video_center' && player) {
            verifiedPause = await pauseVideoCenter(device, identity, view, player.key, bounded);
            await record(recordStep(view, { action: 'pauseVideoCenter', item: player.key }));
            description = localizedText(verifiedPause.tapped ? 'tappedVideoCenter' : 'videoAlreadyPaused', {
              evidence: verifiedPause.evidence,
            });
            outcome = verifiedPause.tapped ? 'dispatched' : 'observed';
          } else if (known && round.toolbar && a.target === round.toolbar.ref && known.anchor) {
            const signature = JSON.stringify([view.app, view.windowIdentity, known.label]);
            if (signature === lastDispatch) outcome = 'NO_PROGRESS';
            else {
              await round.toolbar.tap(identity, checkTarget);
              await record(recordStep(view, { action: 'tapImage', label: known.label, anchor: known.anchor }));
              lastDispatch = signature;
              outcome = 'dispatched';
            }
          } else if (known || (frame && (name === 'tap_visual' || name === 'finish_visual'))) {
            const tap = name !== 'finish_visual';
            if (tap && visualTarget.y < captured.bar) throw Error('VISUAL_TARGET_UNCLEAR');
            const label = known?.label ?? (tap ? a.label : a.message).trim();
            if (!label) throw Error('INVALID_ARGUMENTS');
            // A repeated or flat patch may be unsuitable for image replay.
            // The live point still belongs to the current decision frame.
            const anchor = known?.anchor ?? await imageTarget((frame ?? captured.ocrImage)!, visualTarget).catch(error => {
              // A repeated result can be verified on two live observations
              // without yielding a unique anchor for a future replay.
              const checkedResult = !tap && captured.singleFrame && verifiedNow;
              if ((!directTap && !checkedResult) || reason(error) !== 'VISUAL_TARGET_UNCLEAR') throw error;
              return undefined;
            });
            const signature = JSON.stringify([view.app, view.window, anchor ?? normalizedCenter(visualTarget)]);
            if (tap && signature === lastDispatch) outcome = 'NO_PROGRESS';
            else {
              let fresh = view;
              if (tap && directTap) {
                await executeDecisionTap(device, view, visualTarget, bounded);
              } else if (!captured.singleFrame) {
                if (!anchor) throw Error('VISUAL_TARGET_UNCLEAR');
                fresh = finishView ?? await observe(device, bounded);
                const scope = tap ? { kind: 'visualTap' as const, point: visualTarget } : { kind: 'check' as const };
                guardObservation(identity, view, scope, checkTarget)(fresh);
                const livePoint = tap ? { ...visualTarget, bounds: icon ? hit?.bounds : undefined, fixed: true } : undefined;
                await executeImageTarget(device, identity, fresh, anchor, tap, bounded, livePoint);
              }
              // An unrecordable visual check must never become a replay tap.
              if (tap ? !deferVisualSubmit() : !!anchor) await record(
                recordStep(fresh, anchor ? {
                  action: tap ? 'tapImage' : 'checkImage',
                  label: label.slice(0, 100),
                  anchor,
                } : { action: 'tap', ...normalizedCenter(visualTarget) }),
              );
              if (!tap) {
                progress(description, 'observed');
                return completed(label, a.completion, a.missing,
                  { app: fresh.app, pageLabel: pageLabel(fresh), source: 'visual' }, round.token, page);
              }
              lastDispatch = signature;
              outcome = 'dispatched';
            }
          } else if (name === 'tap' && visual) {
            const command = { action: 'tapScreenText', text: visual.text };
            const signature = JSON.stringify([
              a.target === round.tabRef ? view.windowIdentity : observationId(identity, view, { kind: 'check' }),
              command,
            ]);
            if (signature === lastDispatch) outcome = 'NO_PROGRESS';
            else if (directTap) {
              await executeDecisionTap(device, view, visual, bounded);
              if (!deferVisualSubmit()) await record(recordStep(view, command));
              lastDispatch = signature;
              outcome = 'dispatched';
            } else if (a.target === round.tabRef && round.discover) {
              await round.discover.tap(identity, checkTarget, bounded);
              await record(recordStep(view, command));
              lastDispatch = signature;
              outcome = 'dispatched';
            } else {
              if (captured.dynamicRead) throw Error('STALE_OBSERVATION');
              const fresh = await observe(device, bounded);
              guardObservation(identity, view, { kind: 'visualTap', point: visual }, checkTarget)(fresh);
              await executeTextTarget(device, identity, fresh, visual.text, 'tap', bounded, recognizeText, visual, includeStatusBar);
              if (!deferVisualSubmit()) await record(recordStep(fresh, command));
              lastDispatch = signature;
              outcome = 'dispatched';
            }
          } else if (name === 'stop_task' || name === 'finish' || name === 'wait') {
            const fresh = captured.singleFrame ? view : finishView ?? await observe(device, bounded);
            bounded.throwIfAborted();
            if (captured.dynamicRead) {
              available(fresh);
              const compatible = captured.verifyRows ? sameVerifiedTextSurface : sameVerifiedVisualWindow;
              if (!compatible(view, fresh)) throw Error('STALE_OBSERVATION');
              if (name === 'finish')
                await verifyDynamicText(device, captured, fresh, [a.evidence], bounded, recognizeText);
            } else if (!captured.singleFrame) guardObservation(identity, view, { kind: 'check', selector: target?.selector }, available)(fresh);
            if (name === 'wait') {
              await timers.setTimeout(650, undefined, { signal: bounded });
              await record(recordStep(fresh, { action: 'pause' }));
              outcome = 'dispatched';
            } else if (!a.message.trim()) outcome = 'EMPTY_MESSAGE';
            else {
              if (name === 'finish') {
                if (visual && !captured.dynamicRead && !captured.singleFrame)
                  await executeTextTarget(device, identity, fresh, visual.text, 'check', bounded, recognizeText, visual, includeStatusBar);
                const command = visual
                  ? { action: 'checkScreenText', text: visual.text }
                  : { action: 'check', ...target?.selector };
                const checks = checked?.switches ?? [];
                if (visual || (target ? !checks.some(c => matchingControls(fresh, target.selector).includes(c.node))
                  : !checks.length && fresh.app !== lastHomeApp)) await record(recordStep(fresh, command, target?.node));
                progress(description, 'observed');
                const node = target?.node;
                return completed(a.message.trim(), a.completion, a.missing, {
                  app: fresh.app, pageLabel: pageLabel(fresh), source: visual ? 'ocr' : node ? 'native' : 'foreground',
                  visibleLabels: requestedLabels(request, round.view, fresh),
                  label: visual?.text ?? (node && !node.editable && !node.secret ? node.labels[0] : undefined),
                  checked: node?.checked,
                }, round.token, page);
              }
              return { status: 'failed', reason: 'MODEL_STOPPED', replyRequested: false, answer: a.message.trim(),
                ...(saved.items.length ? { partialItems: saved.items } : {}), modelCalls: loop.modelCalls };
            }
          } else {
            const result = await dispatcher.dispatch(name, a, description, view, {
              // A failed input receipt needs recovery before a dependent
              // submit can be resolved. Ordinary actions use this decision.
              direct: !intent.readOnly && !intent.forbiddenEffects?.length && !queryEdit,
              target, captured, native, page, pixels, checkTarget, lastDispatch, ocrQuery, beforeDispatch: () => checkpoint(true),
            });
            if (result.scrollStart) scroll.begin(result.scrollStart);
            if (name === 'swipe' && result.outcome === 'dispatched' && captured.verifyRows)
              priorReadings = new Set([...screenText.values()].map(line => readingKey(line.text)));
            outcome = result.outcome;
            if (name === 'swipe' && outcome === 'dispatched' && a.note?.trim()) notes.add(a.note.trim());
            if (result.matches) {
              progress(description, outcome);
              return partial(outcome, localizedText('ambiguousApp', {
                name: a.name, ids: result.matches.slice(0, 5).join(', '),
              }), true);
            }
            if (outcome === 'observed') description = localizedText('verifyExistingInput');
            pendingInput = result.pendingInput;
            pendingLaunch = result.pendingLaunch;
            labelsBeforeSwipe = result.priorLabels;
            if (result.signature) lastDispatch = result.signature;
            if (result.home) lastHomeApp = result.home;
          }
          if (outcome === 'INPUT_ALREADY_ATTEMPTED' && (pending || resultHeader)) {
            description = localizedText('duplicateSearch');
          }
          if (outcome === 'dispatched' && queryButton && queryView) {
            if (formReceipt) formReceipt.submitted = true;
            const input = searchField(queryView);
            if (input && search && search.query === pending?.query && search.baseline.app === queryView.app) {
              search.baseline.bounds = { ...input.bounds };
              for (const label of searchBaseline(queryView, input).previous) search.baseline.previous.add(label);
            }
            description = localizedText('searchSubmitted');
          }
          if ((outcome === 'observed' || outcome === 'dispatched' || outcome === 'INPUT_NOT_VERIFIED') && name === 'input_text' &&
              editor && target?.node === editor && formReceipt?.query !== a.text) {
            rememberSearch(view, editor, a.text, false);
          }
        } catch (e) {
          const code = reason(e);
          if (code === 'ACTION_NOT_AUTHORIZED')
            return partial(code, localizedText('actionUnauthorized'), true);
          if (name === 'input_focused' && code === 'INPUT_NOT_VERIFIED') {
            progress(description, code);
            return partial('INPUT_NOT_VERIFIED', localizedText('unverifiedInput'), true);
          }
          if (code === 'ACTION_OUTCOME_UNKNOWN' && name === 'swipe' && single.start && !single.report) {
            progress(description, code);
            let current;
            try { current = visibleSwipeItem(await observe(device, bounded), single.start); }
            catch { /* Preserve the unknown dispatch receipt even on cancellation. */ }
            return { status: 'failed', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText('swipeReceiptLost') + (current ? localizedText('currentlyReading', { text: current }) : '') };
          }
          if (code === 'COMMENT_PANEL_STILL_OPEN' || code === 'COMMENT_CLOSE_UNCONFIRMED') {
            progress(description, code);
            return { status: 'failed', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText(code === 'COMMENT_PANEL_STILL_OPEN' ? 'commentsStillOpen' : 'commentCloseUnconfirmed') };
          }
          if (name === 'pause_video_center' && code === 'VIDEO_PAUSE_UNCONFIRMED') {
            progress(description, code);
            return {
              status: 'failed', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText('pauseUnconfirmed'),
            };
          }
          if (name === 'dismiss_keyboard' && (code === 'KEYBOARD_UNAVAILABLE' || code === 'KEYBOARD_DISMISS_UNVERIFIED')) {
            // The keyboard can be dismissed or bypassed via other navigation.
            // Do not repeat an unconfirmed Escape or assume it succeeded.
            keyboardUnavailable = true;
          } else if (
            !isTransientObservation(code) &&
            !isTargetUnavailable(code) &&
            ![
              'SEARCH_NOT_SUBMITTED',
              'SCREEN_TEXT_UNAVAILABLE',
              'INVALID_ARGUMENTS',
              'INVALID_INPUT_TEXT',
              'APP_NOT_INSTALLED',
              'APP_ID_NOT_LISTED',
              'APP_NAME_UNRESOLVED',
              'APP_NOT_LAUNCHABLE',
              'AMBIGUOUS_APP_ENTRY',
              'BUNDLE_INFO_UNAVAILABLE',
              'INVALID_HARMONY_ENTRY',
              'APP_LAUNCH_REJECTED',
              'APP_LAUNCH_ALREADY_ATTEMPTED',
              'INVALID_APP_ID',
            ].includes(code)
          ) {
            progress(description, code);
            throw e;
          }
          outcome = code;
          if (code === 'VISUAL_TARGET_UNCLEAR' && frame) {
            const preview = name === 'tap_visual' ? pixels : undefined;
            visualMiss = {
              page, point: visualTarget, icon, preview,
              tryAlternative: !!preview && visualMiss?.page === page &&
                ((!!icon && visualMiss.icon?.x === icon.x && visualMiss.icon.y === icon.y) ||
                  !swipePreviewChanged(visualMiss.preview, preview)),
            };
          }
        }
      }
      progress(description, outcome!);
      if ((outcome === 'dispatched' && name !== 'wait') || outcome === 'APP_NOT_FOREGROUND' ||
          outcome === 'INPUT_NOT_VERIFIED') recordDispatch(trace, name, view.app, outcome, tappedLabel);
      if (outcome === 'dispatched' && name !== 'wait') {
        wroteState ||= !!commitWrite;
        lastAction = name;
        commitWrite?.();
      }
      checkpoint();
      choice.commit({ outcome: outcome!, verifiedPause });
      pendingDecision = undefined;
      if (attemptedInput && (outcome === 'dispatched' || outcome === 'observed')) {
        confirmInput(view, attemptedInput.selector, attemptedInput.text);
        if (outcome === 'observed') blocker = lastMissing();
      }
      if (outcome === 'dispatched' && name !== 'wait') {
        if (name !== 'home') lastHomeApp = undefined;
        missingDispatches.delete('action');
        missingDispatches.delete(dispatchKey);
        blocker = lastMissing();
        visualMiss = undefined;
      } else if (outcome !== 'observed' && outcome !== 'dispatched') {
        blocker = { action: description, outcome: outcome! };
        if (outcome === 'INPUT_TARGET_CHANGED') blocker.replacedField = attemptedInput;
        if (!['INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED', 'SWITCH_STATE_UNVERIFIED', 'APP_NOT_FOREGROUND', 'APP_LAUNCH_ALREADY_ATTEMPTED'].includes(outcome!) &&
          (name === 'dismiss_keyboard' ||
            ['swipe', 'tap', 'tap_visual', 'input_text', 'focus_editor', 'input_focused', 'back', 'launch_app', 'open_app_by_name', 'home'].includes(name))) {
          missingDispatches.delete(dispatchKey);
          missingDispatches.set(dispatchKey, blocker);
        }
        // The cited result became stale during the decision. Read the new
        // page's controls first without replaying the navigation or forcing OCR.
        if (name === 'finish' && outcome === 'STALE_OBSERVATION') inspectTextInApp = '';
        else if (
          name !== 'pause_video_center' && name !== 'input_text' && name !== 'input_focused' && (name !== 'swipe' || sendImage || !tappable.length) &&
          (outcome === 'NO_PROGRESS' || isTargetUnavailable(outcome!) || isTransientObservation(outcome!))
        )
          inspectTextInApp = view.app;
      }
      if (outcome === 'dispatched' && ['tap', 'back', 'tap_visual', 'home', 'launch_app', 'open_app_by_name', 'swipe'].includes(name)) {
        const destination = targets.get(a.target)?.selector ?? screenText.get(a.target)?.text ?? matched.get(a.target)?.label ??
          (name === 'tap_visual' ? [a.x, a.y] : a.app ?? a.name ?? a.direction);
        tracker.moved(name, destination);
      }
      tracker.afterDecision(name, outcome!);
      if (outcome === 'dispatched' || outcome === 'observed') {
        retries = failureCount = 0;
        rejectedFinish = undefined;
        if (outcome === 'dispatched' && !intent.readOnly) {
          const delay = transitionDelay(name, tappedLabel ?? screenText.get(a.target)?.text ?? matched.get(a.target)?.label ?? a.label);
          if (delay) await timers.setTimeout(delay, undefined, { signal: bounded });
        }
      } else {
        if (++failureCount >= 6) return partial(outcome!);
        await retryDelay(++retries, deadline, bounded);
      }
    }

    // Retry from a fresh observation, keeping the evidence, action receipts,
    // history, recording and deadline for the entire turn.
    const result = await runConversationGraph<Round, Selection, ConversationResult>({
      checkTime, observe: observeRound, decide: decideRound, act,
      retryResult(result) {
        if (result.status !== 'failed' || !result.reason || direct || result.stopRetry ||
            !pendingReceipts.has(result.reason)) return;
        const count = rejectedFinish?.reason === result.reason ? rejectedFinish.count + 1 : 1;
        rejectedFinish = { reason: result.reason, count };
        progress(localizedText('finish'), result.reason);
        if (count >= 3) return;
        return result.reason;
      },
      retryError(error) {
        const code = reason(error);
        if (direct || malformedReplies >= 6 || (single.start && !single.report) ||
            !(isTransientObservation(code) || isTargetUnavailable(code) || retryableModelError(code))) return;
        return code;
      },
      async retry(code) {
        const pendingAction = pendingDecision?.name;
        pendingDecision?.commit({ outcome: code });
        pendingDecision = undefined;
        blocker = { action: pendingAction ?? localizedText('findingAlternateRoute'), outcome: code };
        checkpoint();
        activity?.(localizedText('findingAlternateRoute'));
        await retryDelay(++retries, deadline, bounded);
      },
    });
    return { ...result, ...(saved.evidence.length && { evidence: saved.evidence }),
      ...(planner.plan && { replans: planner.plan.replans }) };
  }
  try {
    return withCriteria(await run());
  } catch (e) {
    return withCriteria(failure(e));
  }
  function failure(e: unknown): ConversationResult {
    const code =
      reason(e) === 'ACTION_OUTCOME_UNKNOWN'
        ? reason(e)
        : reason(e) === 'RUN_TIMEOUT' || (signal.aborted && reason(signal.reason) === 'RUN_TIMEOUT')
          ? 'TIME_BUDGET'
        : signal.aborted
          ? 'CANCELLED'
          : bounded.aborted
            ? 'TIME_BUDGET'
            : reason(e);
    if (code === 'TIME_BUDGET') return partial(code, undefined, resumeNeedsReview);
    if (code === 'MODEL_CALL_BUDGET' || code === 'MODEL_RETRY_BUDGET')
      return partial(code, localizedText(code === 'MODEL_CALL_BUDGET' ? 'callBudget' : 'retryBudget'), true);
    if (malformedReplies >= 6 && code === replyIssue) return partial(code);
    if (code === 'SENSITIVE_OR_BLOCKED_SCREEN' && gate) {
      checkpoint();
      return partial(code, localizedText(gate === 'login' ? 'loginGate' : 'verificationGate'), true);
    }
    // The driver stops before typing when it cannot verify the clear. The
    // deletion itself is still unconfirmed, so keep the failure and review gate.
    if (code === 'ACTION_OUTCOME_UNKNOWN' && e instanceof Error &&
        e.cause instanceof Error && e.cause.message === 'FIELD_NOT_CLEARED')
      return { status: 'failed', reason: code, answer: localizedText('fieldClearUnconfirmed'), modelCalls: loop.modelCalls };
    if (code === 'DEVICE_LOCKED' || code === 'DEVICE_AUTH_REQUIRED') return partial(code, localizedText('locked'), true);
    if (code === 'LOCK_STATE_UNAVAILABLE') return partial(code, localizedText('lockUnavailable'), true);
    if (code === 'DEVICE_OFFLINE' || code === 'DEVICE_UNAVAILABLE')
      return partial(code, localizedText('disconnected'), true);
    if (code === 'APPIUM_SESSION_UNAVAILABLE' || code === 'APPIUM_UNREACHABLE')
      return partial(code, localizedText('sessionLost'), true);
    if (isTransientObservation(code))
      return partial(code, localizedText('unstableScreen'), true);
    return {
      status: 'failed',
      reason: code,
      modelCalls: loop.modelCalls,
    };
  }
}
