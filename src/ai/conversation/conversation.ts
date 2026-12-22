import { focusEditor } from '../../execution/focus-editor.js';
import { validFocusedText } from '../../execution/field-safety.js';
import { searchFailureMessage, searchReport } from './search-report.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { conversationTools, locationTools, rankedRecoveryTools } from './tools.js';
import { decisionHint, replyHint } from './prompts.js';
import { conversationContext, type ConversationGuide } from './context.js';
import { AgentTurn, type Decision } from '../loop/turn.js';
import { retryableModelError, retryDelay } from './retry.js';
import { runConversationGraph } from './graph.js';
import { channelFeed, channelTopics, topicCount } from './channel-topics.js';
import type { Decide } from '../loop/protocol.js';
import { conversationLanguage, conversationText, type ConversationTextKey } from './i18n.js';
import { screenControls, topControlAt, normalizedCenter, inspectFrame, visualIcons } from './perception.js';
import { locateTarget, ScreenLocator, type LocatorOptions } from './locate.js';
import { ConversationProgress } from './progress.js';
import { accessGate } from './access-gate.js';
import { CollectionRoute, collectionHint, searchEntry } from './collection-route.js';
import type { FindingResult } from './findings.js';
import type { RankedSearch } from './item-request.js';
import type { CollectedItem } from './item-collection.js';
import { CollectionSession, existingResult, itemRefs, itemSelector, ocrRole, saveItem, type ItemArgs } from './collection-session.js';
import { nativeDispatcher, type PendingInput, type PendingLaunch, type SingleSwipe } from './dispatch.js';
import { GoalVerifier } from './goal-verifier.js';
import { ConversationGoals, conversationSearch, videoChannelQuery, type GoalProof } from './goals.js';
import { videoSearchMatches } from '../../perception/ocr/video-search.js';
import { wechatSearchWindow } from '../../devices/android/visual-motion.js';
import { executeLocal, isRetiredInvocation, localOperation } from './local.js';
import { ActionIntent } from '../../execution/intent.js';
import { activeTaskDevice, checkTaskLock } from '../../skills/readiness.js';
import { continuing, type Continuation } from './continuation.js';
import { asksBluetoothState } from '../../features/bluetooth/task.js';
import { deviceCapabilities } from '../../perception/layout/native.js';
import type { Platform } from '../../devices/types.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { executeTextTarget, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { pauseVideoCenter, readVideoPlayer } from '../../features/video/player.js';
import { singleSwipeRequest, unverifiedSwipe, verifySingleSwipe, visibleSwipeItem } from '../../features/video/single-swipe.js';
import {
  asksToSubmitQuery, executeVerifiedSearch, firstSearchResult, requestedSearch, searchBaseline, searchField, searchForm,
  searchResultHeader, searchResultMarker, submitButtons,
  type SearchEvidence, type SearchRequest,
} from '../../features/search/verified-search.js';
import {
  imageTarget,
  executeImageTarget,
  swipePreviewChanged,
} from '../../perception/image/matching.js';
import { reason, reportObservationCheck } from '../../execution/observation.js';
import { isTargetUnavailable, isTransientObservation, readObservation, withObservationChecks } from '../../execution/observation.js';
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

type Dialogue = { user: string; assistant?: string; reason?: string; collection?: RankedSearch };
export type ConversationResult = {
  status: string; reason?: string; answer?: string; modelCalls: number; replyRequested?: boolean;
  items?: CollectedItem[]; partialItems?: CollectedItem[];
};
type InputTarget = { app: string; selector: Selector; text: string };
type BlockedAction = {
  action: string;
  outcome: string;
  navigation?: boolean;
  replacedField?: InputTarget;
  previousVisualTargets?: Set<string>;
};
export const conversationTimeLimitMs = 10 * 60_000;
function recoverable(code: string) {
  return isTransientObservation(code) || isTargetUnavailable(code) || retryableModelError(code) ||
    ['FINISH_EVIDENCE_REQUIRED', 'FINDINGS_INCOMPLETE', 'APP_NOT_FOREGROUND',
      'TASK_INCOMPLETE', 'SWIPE_NOT_DISPATCHED', 'NO_PROGRESS', 'SEARCH_LAYOUT_UNAVAILABLE',
      'SEARCH_NOT_SUBMITTED', 'SEARCH_RESULTS_UNVERIFIED', 'INPUT_NOT_VERIFIED',
      'SWITCH_STATE_UNVERIFIED', 'SCREEN_TEXT_UNAVAILABLE', 'KEYBOARD_UNAVAILABLE',
      'KEYBOARD_DISMISS_UNVERIFIED', 'TOOL_UNAVAILABLE', 'INVALID_ARGUMENTS', 'APP_NAME_UNRESOLVED',
      'APP_NOT_INSTALLED', 'APP_ID_NOT_LISTED', 'APP_LAUNCH_REJECTED', 'APP_NOT_LAUNCHABLE'].includes(code);
}
// Between decisions an app switch or animation can leave the foreground unreadable for seconds.
const screenTransitionDelays = [200, 400, 800, 1600, 2000];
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
  options?: LocatorOptions & { guidance?: ConversationGuide; initialView?: View },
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
  const ranked = previous?.collection ?? current?.collection;
  if (previous) context[context.length - 1] = { user: previous.request };
  const language = conversationLanguage(context);
  const localizedText = (key: ConversationTextKey, values?: Record<string, string>) => conversationText(language, key, values);
  const message = context.at(-1)?.user ?? '';
  // A quoted search term may itself contain a legacy command.
  const request = ranked ? '' : message;
  const guidance = options?.guidance;
  if (previous?.review)
    return { status: 'needs_review', reason: 'RESUME_REVIEW_REQUIRED', modelCalls: 0,
      answer: localizedText('resumeReview'), replyRequested: true };
  if (isRetiredInvocation(request))
    return { status: 'failed', reason: 'UNSUPPORTED_COMMAND', modelCalls: 0 };
  const direct = localOperation(request);
  // Local-only arguments and older commands stay out of the provider history.
  for (let i = context.length - 2; i >= 0; i--)
    if (isRetiredInvocation(context[i].user) || localOperation(context[i].user)) context.splice(i, 1);
  let searchTurn = context.length - 1;
  while (searchTurn > 0 && context[searchTurn - 1].reason === 'SEARCH_NOT_SUBMITTED' &&
    /^(?:继续|重试|再试一次|continue|retry)[。！!.]?$/i.test(context[searchTurn].user.trim())) searchTurn--;
  const searchInstruction = direct || ranked ? '' : context[searchTurn]?.user ?? '';
  const channelQuery = platform === 'android' ? videoChannelQuery(searchInstruction) : undefined;
  const quickSearch = !previous && !direct && /^(?:搜索(?:一下)?\s*|search\s+(?:for\s+)?)(?:「[^」]+」|“[^”]+”|"[^"]+"|[\p{L}\p{N}_-]{1,40})[。.!！]?$/iu.test(request.trim()) &&
    !/然后|接着|并|之后|再|不要|不许|禁止|勿/.test(request) ? conversationSearch(request) : undefined;
  const swipeRequest = !direct ? singleSwipeRequest(request) : undefined;
  const standaloneHome = /^(?:请\s*)?(?:帮我\s*)?(?:返回到?|回到?|退出到)(?:手机)?(?:桌面|主屏幕)[。！.!]?$/.test(request.trim());
  const single: SingleSwipe = {};
  const goals = new GoalVerifier();
  const plan = new ConversationGoals(ranked ?? searchInstruction, platform, previous?.goals);
  function checkTime() {
    bounded.throwIfAborted();
    if (Date.now() >= deadline) throw Error('TIME_BUDGET');
  }
  const loop = new AgentTurn(decide, deadline, checkTime);
  const session = new CollectionSession();
  const route = new CollectionRoute();
  let settling = 0;
  if (previous && plan.completedSearch && !plan.collectionProgress?.items.length) route.reuseResults();
  let retries = 0;
  let routeMisses = 0;
  let pendingDecision: Decision | undefined;
  let iteration = -1;
  const collectionQuery = plan.progress?.collection && !previous?.review && !plan.completedSearch
    ? ranked?.query ?? conversationSearch(searchInstruction)?.query : undefined;
  const explicitGesture = !!swipeRequest ||
    /滑动|上滑|下滑|左滑|右滑|划[上下左右]|滚动|\b(?:swip(?:e|ing)|scroll(?:ing)?)\b/i.test(request);
  // Unrecognized page names have no reliable app ID or switch selector.
  // At minimum, require an observed transition for a navigation command.
  const needsTransition = !plan.progress && /^(?:(?:请|帮我|please\b)\s*)*(?:打开|进入|点开|(?:open|go to|enter)\s+).+/i.test(request.trim());
  const searchRequest = previous && plan.completedSearch ? undefined : requestedSearch(searchInstruction);
  const intent = new ActionIntent(ranked ? { searchQuery: ranked.query } : request);
  if (platform === 'android') device = withObservationChecks(device, { signal: bounded });
  if (!intent.observeOnly) device = activeTaskDevice(device, platform, bounded, fresh => {
    available(fresh);
    activity?.(localizedText('screenRestored'));
  });
  const proof: GoalProof = {};
  const dispatcher = nativeDispatcher(device, identity, platform, signal, bounded, record, goals, swipeRequest, single);
  let searchEvidence: (SearchEvidence & { app: string }) | undefined;
  let searchStart: ReturnType<typeof searchBaseline> | undefined;
  // A failed result read is not permission to resubmit. Keep the receipt
  // across model decisions, even when Back restores the same editor.
  const attemptedForms = new Map<string, { submitted: boolean; value?: string }>();
  let keyboardUnavailable = false;
  let returningToList = false;
  function formKey(view: View, field: Control) {
    return JSON.stringify([view.app, view.window, field.role, field.id]);
  }
  function alreadyAttempted(view: View, field: Control) {
    const receipt = attemptedForms.get(formKey(view, field));
    return receipt && (receipt.submitted || receipt.value === field.value);
  }
  function searchRecovery(view: View, field: Control, collecting: boolean) {
    const key = formKey(view, field);
    return {
      sent(submitted: boolean) {
        attemptedForms.set(key, { submitted, value: field.value });
        lastDispatch = JSON.stringify([key, submitted ? 'submit' : 'edit']);
      },
      // A collection can use the normal route to find an app-wide result
      // list. A standalone search must retain the exact pre-submit baseline.
      retryRead: collecting ? undefined : async (attempt: number) => {
        activity?.(localizedText('observingPhone'));
        await retryDelay(attempt, deadline, bounded);
      },
    };
  }
  let searchFailure: string | undefined;
  let requestedFinishTool = false;
  const notes = new Set<string>(previous?.notes);
  let pendingFocus: { app: string; window: string; id: string } | undefined;
  let insertion: { identity: string; app: string; window: string; text: string } | undefined;
  let visualMiss: { page: string; point: Point; icon?: Point; preview?: Buffer; tryAlternative: boolean } | undefined;
  const tracker = new ConversationProgress();
  let lastHomeApp: string | undefined;
  let blocker: BlockedAction | undefined;
  const missingDispatches = new Map<string, BlockedAction>();
  function lastMissing() { return [...missingDispatches.values()].at(-1); }
  // Only new, host-verified evidence can retire a missed exploratory route.
  // A tap by itself, a model claim or a different page is not a milestone.
  function reachedMilestone() {
    if (explicitGesture) return;
    for (const [key, failure] of missingDispatches) {
      if (failure.navigation && failure.outcome === 'STALE_OBSERVATION') missingDispatches.delete(key);
    }
    if (blocker?.navigation) blocker = lastMissing();
  }
  let labelsBeforeSwipe: Set<string> | undefined;
  let pendingInput: PendingInput | undefined;
  let pendingSearchSubmit: { app: string; query: string } | undefined;
  let pendingLaunch: PendingLaunch | undefined;
  let imageIssue: string | undefined;
  const locator = new ScreenLocator(loop, options);
  let captureIssue: string | undefined;
  let captureRetries = 0;
  let replyIssue: string | undefined;
  let lastAction = previous?.lastAction;
  let lastSaved = '';
  let resumeNeedsReview = false;
  let previousMilestones = 0;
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
  const recordedReadings = new Set<string>();
  const checkKey = (view: View, { selector, node }: ReturnType<ConversationGoals['switchChecks']>[number]) =>
    JSON.stringify([view.app, view.window, selector, node.checked]);
  function checkpoint(inFlight = false) {
    if (!continuation) return;
    const state = {
      request: message, ...(ranked && { collection: ranked }), goals: plan.snapshot(), notes: [...notes].slice(-32),
      lastAction,
      review: inFlight || !!direct || !!single.start ||
        !!pendingInput || !!pendingSearchSubmit ||
        goals.pendingSwitch || !!goals.inputs.pendingCount,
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
  function partial(reason: string, explanation?: string, replyRequested = false) {
    if (plan.progress?.collection && reason === 'TIME_BUDGET') {
      replyRequested = resumeNeedsReview;
    }
    let stop = explanation;
    if (!stop) {
      if (reason === 'TIME_BUDGET') stop = localizedText(resumeNeedsReview ? 'resumeReview' :
        plan.progress?.collection && continuation ? 'collectionTimeout' : 'timeLimit');
      else if (reason.startsWith('MODEL_')) stop = localizedText('modelNoAction');
      else if (reason === 'VISUAL_TARGET_UNCLEAR') stop = localizedText('unclearTarget');
      else stop = localizedText('stalled');
      const missing = lastMissing();
      if (missing) stop += localizedText('actionNotDispatched', { action: missing.action });
      else if (blocker && blocker.action !== localizedText('findingAlternateRoute'))
        stop += localizedText('lastAction', { action: blocker.action });
      if (reason === 'TIME_BUDGET' && searchFailure) stop += '\n' + searchFailure;
    }
    const items = plan.progress?.count ? plan.findings : [...notes];
    const findings = items.length
      ? localizedText('findings') + items.map((n) => '- ' + n).join('\n') + '\n\n'
      : '';
    return {
      status: 'needs_review',
      reason,
      replyRequested,
      answer: findings + stop,
      ...(ranked && { partialItems: plan.verifiedPrefix }),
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
  function incompleteSearch(view: View | undefined, request: SearchRequest) {
    const failure = { reason: 'SEARCH_NOT_SUBMITTED' as const, actual: view && searchField(view)?.value };
    return { status: 'needs_review', reason: failure.reason, answer: searchFailureMessage(request, failure, language), modelCalls: loop.modelCalls };
  }
  function incompleteLaunch(actual: string) {
    const app = goals.unconfirmedApp;
    if (app) return partial('APP_NOT_FOREGROUND', localizedText('foregroundUnconfirmed', { app, actual }));
  }
  function unmetGoal(view: View, evidence?: Control) {
    if (goals.unconfirmedApp) return incompleteLaunch(view.app);
    if (goals.pendingSwitch) return partial('SWITCH_STATE_UNVERIFIED', localizedText('unverifiedSwitch'));
    if (pendingSearchSubmit) return incompleteSearch(view.app === pendingSearchSubmit.app ? view : undefined,
      { query: pendingSearchSubmit.query, firstResult: false });
    if (goals.inputs.blocksFinish(view, evidence)) {
      const edit = goals.inputs.pendingSearch;
      if (edit?.submitted) return partial('SEARCH_RESULTS_UNVERIFIED',
        localizedText('resultQueryUnconfirmed', { query: edit.text }).trim());
      if (edit?.written) return incompleteSearch(view.app === edit.before.app ? view : undefined,
        { query: edit.text, firstResult: false });
      return partial('INPUT_NOT_VERIFIED', localizedText('unverifiedInput'));
    }
    if (intent.requested.length && !lastDispatch && !previous)
      return partial('ACTION_NOT_VERIFIED', localizedText('impactMissing'), true);
  }

  function checkPlan(fresh: View, evidence?: Control) {
    const unmet = unmetGoal(fresh, evidence);
    if (unmet) return { unmet };
    const result = plan.verify(fresh, proof);
    if (result.reason) return { unmet: partial(result.reason, result.answer ?? localizedText('goalMissing'), true) };
    return { result };
  }

  async function recordFinding(fresh: View, saved: FindingResult, title: string, item: boolean) {
    for (const check of saved.checks) {
      if (!hasSpace()) throw Error('RECORDING_FULL');
      await record(check.node.role === ocrRole
        ? recordStep(fresh, { action: 'checkScreenText', text: check.node.labels[0] })
        : recordStep(fresh, { action: 'check', ...check.selector }, check.node));
    }
    if (!saved.finding) return;
    retries = 0;
    routeMisses = 0;
    tracker.advanced();
    reachedMilestone();
    blocker = lastMissing();
    const count = plan.progress!.count!;
    checkpoint();
    return localizedText(item ? 'savedItem' : 'savedFinding', {
      title, done: String(count.collected), total: String(count.required),
    });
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
    if (goals.inputs.hasResult(fresh) && !goals.inputs.hasResult(view)) {
      // The result first appeared while the model was deciding.
      view = fresh;
      fresh = await observe(device, bounded);
      available(fresh);
    }
    goals.observeForeground(fresh.app);
    await confirmLaunch(fresh);
    goals.confirmSwitches(fresh);
    goals.inputs.observe(fresh);
    for (const { query, recordSearch } of goals.inputs.settle(view, fresh)) {
      proof.search = query;
      proof.searchApp = fresh.app;
      if (recordSearch) {
        if (!hasSpace()) throw Error('RECORDING_FULL');
        await record(recordStep(fresh, { action: 'verifiedSearch', query, firstResult: false }));
        if (!hasSpace()) throw Error('RECORDING_FULL');
      }
      if (pendingSearchSubmit?.app === fresh.app && pendingSearchSubmit.query === query) pendingSearchSubmit = undefined;
      progress(localizedText('verifySearch', { query }), 'observed');
    }
    plan.observe(fresh, proof);
    return fresh;
  }
  try {
    checkTime();
    checkpoint();
    await checkTaskLock(device, bounded);

    // Wait for WeChat to come to the foreground when the task starts on
    // the launcher. Never restart a partially collected list on resume.
    const resumeFeed = previous?.lastAction === 'tap_visual' && context.at(-2)?.reason === 'STALE_OBSERVATION' &&
      !notes.size && !previous.goals?.completed?.length;
    let topics = useImages && channelQuery && (!previous || resumeFeed) && !intent.observeOnly
      ? topicCount(request, channelQuery) : undefined;
    let inTopicRoute = false;

    async function observeRound() {
      iteration++;
      if (!hasSpace()) throw Error('RECORDING_FULL');
      activity?.(localizedText(blocker ? 'findingAlternateRoute' : 'observingPhone'));
      let view: View;
      try {
        const initial = topics && !iteration ? options?.initialView : undefined;
        view = initial ?? single.readback?.view ?? await readObservation(() => device.snapshot(), bounded, screenTransitionDelays);
      } catch (error) {
        if (swipeRequest && single.start && !single.report && !bounded.aborted &&
          (isTransientObservation(reason(error)) || reason(error) === 'DEVICE_UNAVAILABLE'))
          return { ...unverifiedSwipe(swipeRequest), modelCalls: loop.modelCalls };
        throw error;
      }
      available(view);
      // A detail page can expose its tabs before replacing the skeleton
      // controls. Bind the model's refs to the settled read, never reissue a
      // rejected click against an inferred replacement.
      if (session.opening(view)) {
        view = await observe(device, bounded);
        available(view);
      }
      if (previous && !iteration) activity?.(localizedText('resumed'));
      goals.observeForeground(view.app);
      if (direct?.kind === 'locate') {
        if (!useImages || !options?.locator) throw Error('MODEL_PROFILE_UNAVAILABLE');
        activity?.(localizedText('locateTarget'));
        const frame = await inspectFrame(device, identity, view, bounded, {
          inspectScreen: true, sendImage: false, recognizeText,
        });
        available(view, frame.screenText, frame.ocrView);
        if (!frame.ocrImage) return partial('SCREEN_TEXT_UNAVAILABLE', localizedText('noVisualEvidence'));
        const hit = await locateTarget(loop, direct.description, frame.ocrImage, view, visualIcons(view), options);
        if (!hit) return partial('VISUAL_TARGET_UNCLEAR', localizedText('unclearTarget'));
        guardObservation(identity, view, { kind: 'visualTap', point: hit }, available)(await observe(device, bounded));
        const answer = localizedText('locatedPoint', { point: JSON.stringify(normalizedCenter(hit)) });
        return { status: 'succeeded', answer, modelCalls: loop.modelCalls };
      }
      if (direct) {
        const { kind, ...args } = direct;
        const step = recordStep(view, { action: kind, ...args });
        checkpoint(true);
        await executeLocal(direct, view, device, platform, bounded);
        await record(step);
        const answer = localizedText(kind);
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
        if (swipeRequest.compare) progress(localizedText('verifyingSwipe'), checked.result.reason ?? 'observed');
        // For a standalone swipe the phone has already answered the whole request.
        // A second model reply cannot improve or overturn that observation.
        if (checked.result.status !== 'succeeded' || (swipeRequest.reportOnly && !missingDispatches.size))
          return unmetGoal(checked.view) ?? { ...checked.result, modelCalls: loop.modelCalls };
        view = checked.view;
        screenAvailable(view);
      }
      await confirmLaunch(view);
      if (topics && channelQuery && view.app === 'com.tencent.mm') {
        const count = topics;
        topics = undefined;
        if (view.visualFallback && (!previous || channelFeed(view)) && !pendingInput && !pendingSearchSubmit &&
            !goals.pendingEvidence && !proof.search && !notes.size) {
          inTopicRoute = true;
          const result = await channelTopics({
            device, identity, signal: bounded, loop, count, query: channelQuery, checkTime, available,
            recognize: recognizeText, preview, hasSpace, record, progress, initialView: view,
            anchors: () => continuation?.navigationAnchors?.('com.tencent.mm') ?? [],
            checkpoint(inFlight, action) {
              if (action) lastAction = action;
              checkpoint(inFlight);
            },
          });
          if (result.answer) return { status: 'succeeded', answer: result.answer, modelCalls: loop.modelCalls };
          if (result.missingPrefix) return partial('FINDINGS_INCOMPLETE', '已翻页，但无法核实前几条视频的顺序或主题。');
          inTopicRoute = false;
          return;
        }
      }
      const inCollectionApp = await plan.checkCollectionApp(view, device, bounded, proof);
      plan.observe(view, proof);
      const collectionSearch = inCollectionApp && collectionQuery && plan.allowAutomaticRows &&
        !explicitGesture && !plan.completedSearch && !searchRequest && !pendingInput &&
        !pendingSearchSubmit && !goals.pendingEvidence && !proof.search;
      const localSearch = quickSearch || (collectionSearch ? { query: collectionQuery, firstResult: false } : undefined);
      const editor = localSearch && searchForm(view);
      // Back may reveal the editor of an item-specific search. Let the
      // model check its scope before typing or submitting on that path.
      // Consult a guide before choosing the route, including the fast path
      // for searches. Keep the host's verified search and ranked-result tools.
      const consultGuide = !!guidance && !loop.decisions;
      const chooseEditor = editor && (guidance || (ranked && returningToList)) ? localSearch : undefined;
      if (localSearch && editor && !chooseEditor && !alreadyAttempted(view, editor.field) && !intent.hasForbiddenWrites) {
        const description = localizedText('verifySearch', { query: localSearch.query });
        activity?.(description);
        checkpoint(true);
        const evidence = await executeVerifiedSearch(device, identity, view, localSearch, bounded,
          searchRecovery(view, editor.field, !!collectionSearch));
        if ('reason' in evidence) {
          progress(description, evidence.reason);
          return partial(evidence.reason, searchFailureMessage(localSearch, evidence, language));
        }
        searchFailure = undefined;
        await record(recordStep(view, { action: 'verifiedSearch', ...localSearch }));
        progress(description, 'observed');
        if (!collectionSearch) return { status: 'succeeded', answer: searchReport(evidence, language), modelCalls: loop.modelCalls };
        proof.search = evidence.query;
        proof.searchApp = view.app;
        checkpoint();
        return;
      }
      if (inCollectionApp && collectionQuery && !plan.completedSearch && !searchRequest && !pendingInput &&
        !pendingSearchSubmit && !goals.pendingEvidence && !proof.search) {
        const seen = existingResult(view, collectionQuery);
        if (seen) {
          const fresh = await observe(device, bounded);
          available(fresh);
          const again = existingResult(fresh, collectionQuery);
          if (!again || seen.marker !== again.marker || seen.page !== again.page) return;
          proof.search = collectionQuery;
          proof.searchApp = fresh.app;
          searchFailure = undefined;
          plan.observe(fresh, proof);
          if (plan.completedSearch) {
            route.reuseResults();
            for (const node of [again.header, again.node]) {
              if (!hasSpace()) throw Error('RECORDING_FULL');
              await record(recordStep(fresh, { action: 'check', ...itemSelector(fresh, node) }, node));
            }
            progress(localizedText('existingSearch', { query: collectionQuery }), 'observed');
          }
          view = fresh;
        }
      }
      let verifiedInput: string | undefined;
      const lastInput = pendingInput;
      if (pendingInput) {
        const { before, field, selector, text, recording, description } = pendingInput;
        const written = hasWrittenValue(before, view, field, selector.label, text);
        goals.inputs.defer(pendingInput, searchInstruction, written);
        if (written) {
          await record(recording);
          progress(localizedText('actionVerified', { action: description }), 'observed');
          verifiedInput = description;
          confirmInput(view, selector, text);
          blocker = lastMissing();
          tracker.advanced();
          if (!hasSpace()) throw Error('RECORDING_FULL');
        } else if (searchField(before) === field && asksToSubmitQuery(searchInstruction, text))
          pendingSearchSubmit = { app: before.app, query: text };
        pendingInput = undefined;
      }
      if (plan.progress?.count && goals.inputs.hasResult(view)) view = await recheck(view);
      const unverifiedInput = goals.inputs.observe(view);
      checkpoint();
      let routeJustAdvanced = false;
      const automatic = inCollectionApp && plan.allowAutomaticRows && !!plan.completedSearch &&
        !explicitGesture && !intent.observeOnly && !intent.requested.length &&
        !pendingSearchSubmit && !goals.pendingEvidence && !pendingLaunch && !unverifiedInput &&
        (!searchRequest || !!searchEvidence);
      if (automatic && plan.collectionProgress) {
        view = await route.read(plan, session, view, async () => {
          const fresh = await observe(device, bounded);
          available(fresh);
          return fresh;
        }, async (title, saved, fresh) => {
          const description = await recordFinding(fresh, saved, title, true);
          if (description) {
            routeJustAdvanced = true;
            progress(description, 'observed');
          }
        });
        if (route.orderUnverified)
          blocker = { action: localizedText('collectionIncomplete'), outcome: 'COLLECTION_ORDER_UNVERIFIED' };
        if (!await plan.checkCollectionApp(view, device, bounded, proof)) return;
      }
      if (automatic && !plan.progress?.remaining.length && !lastMissing()) {
        const checked = checkPlan(view);
        if (checked.unmet) return checked.unmet;
        if (checked.result.answer && !checked.result.checks.length)
          return { status: 'succeeded', answer: checked.result.answer, items: checked.result.items, modelCalls: loop.modelCalls };
      }
      tracker.stage(plan.progress);
      if (tracker.looped(identity, view))
        blocker = { action: localizedText('findingAlternateRoute'), outcome: 'NAVIGATION_LOOP' };
      const milestones = plan.progress;
      if (milestones && milestones.completed.length > previousMilestones) {
        reachedMilestone();
        previousMilestones = milestones.completed.length;
        const milestone = localizedText('checkpoint', {
          done: String(previousMilestones), total: String(previousMilestones + milestones.remaining.length),
        });
        if (previousMilestones + milestones.remaining.length > 1) progress(milestone, 'observed');
        else activity?.(milestone);
      }
      const page = observationId(identity, view, { kind: 'check' });
      const visualPoint = visualMiss?.page === page ? visualMiss.point : undefined;
      const token = 't' + (iteration + 1);
      const collection = inCollectionApp ? plan.collectionProgress : undefined;
      const activeItem = collection && session.observe(view, collection.items);
      const nativeControls = screenControls(view, visualPoint, labelsBeforeSwipe, request, !!collection);
      const { targets, controls, newLabelRefs, tappable } = nativeControls;
      labelsBeforeSwipe = undefined;
      // Give the new item's native evidence the first look. The model can still request an image.
      if (newLabelRefs.length) inspectTextInApp = '';
      const player = platform === 'android' ? readVideoPlayer(view) : undefined;
      const offeredSearch = searchRequest ?? chooseEditor;
      const form = inCollectionApp && offeredSearch && !searchEvidence ? searchForm(view) : undefined;
      const currentForm = form || editor;
      const blockedForm = currentForm && alreadyAttempted(view, currentForm.field);
      const capabilities = deviceCapabilities(device, view);
      if (form && searchRequest?.firstResult && !capabilities.structuredResults)
        return partial('SEARCH_LAYOUT_UNAVAILABLE', localizedText('searchLayoutUnavailable'));
      const visualFallback = !!view.visualFallback;
      const sendImage = useImages && imageIssue === undefined;
      const locationScope = !useImages || !capabilities.screenshot || (!sendImage && !options?.locator) ||
        form || blockedForm || swipeRequest?.reportOnly ? undefined
        : !ranked ? 'open' as const
        : inCollectionApp && !plan.completedSearch && !goals.pendingEvidence && !proof.search
          ? route.searchLocation(view) : undefined;
      const needsRecovery = visualFallback || consultGuide || settling >= 2 || routeMisses >= 2 ||
        tracker.repeating || route.orderUnverified;
      const lookup = locator.begin(page, locationScope, needsRecovery && !consultGuide && !returningToList &&
        !searchFailure && !tracker.repeating && routeMisses < 2);
      const { enabled: canLocate, description: locate, scope: scoped } = lookup;
      const recovering = !!ranked && (needsRecovery || !!locate);
      // A failed screenshot can fall back to fresh controls only if a tree exists.
      if (visualFallback) captureIssue = undefined;
      const useNativeView = captureIssue !== undefined;
      const focused = platform === 'android' && device.focusedInput && !nativeControls.fields.length && !tappable.length &&
        !ranked && !collection && !form && !swipeRequest && !view.controls.some(c => c.editable || c.secret)
        ? await device.focusedInput.read(view, bounded) : undefined;
      const focusTarget = platform === 'android' && !focused && !view.controls.length && !ranked &&
        !collection && !swipeRequest && device.focusedInput?.locate && lastAction !== 'focus_editor' && lastAction !== 'input_focused'
        ? await device.focusedInput.locate(view, bounded) : undefined;
      // Focus is the only change expected here. A matching live Android
      // field ID gives stronger evidence than another picture of a keyboard.
      const justFocused = !!pendingFocus && !!focused && pendingFocus.app === view.app &&
        pendingFocus.window === focused.window && parseInt(pendingFocus.id, 16) === Number(focused.fieldId);
      pendingFocus = undefined;
      const inspectScreen = capabilities.screenshot && (!ranked || recovering) &&
        (!!locate || visualFallback || (!justFocused && !tappable.length && !nativeControls.fields.length) || inspectTextInApp === view.app ||
          (recovering && useImages && !imageIssue));
      if (insertion && (insertion.app !== view.app || insertion.window !== view.window ||
          (focused && focused.identity !== insertion.identity) || lastAction !== 'input_focused')) insertion = undefined;
      const preferText = inspectScreen && sendImage && !visualFallback && !visualPoint && !recovering &&
        inspectTextInApp !== view.app && !tracker.repeating;
      let captured;
      try {
        if (inspectScreen && !useNativeView)
          activity?.(localizedText(locate ? 'locateTarget' : sendImage && !preferText ? 'readingScreenshot' : 'recognizingScreenText'));
        captured = await inspectFrame(device, identity, view, bounded, {
          inspectScreen, sendImage: sendImage && !locate, preferText, visualPoint, captureIssue, imageIssue, recognizeText,
          insertedText: insertion?.text,
          navigation: inspectScreen && !ranked && !collection && !swipeRequest && !locate && !tappable.length &&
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
        const autoplay = visualFallback && code === 'STALE_OBSERVATION' && wechatSearchWindow(view);
        if ((visualFallback || code === 'STALE_OBSERVATION') && captureRetries < (autoplay ? 3 : 1)) {
          captureRetries++;
          if (autoplay) await retryDelay(captureRetries, deadline, bounded);
        } else if (visualFallback) return partial(code, localizedText('unstableScreen'), true);
        else {
          captureRetries = 0;
          captureIssue = code;
          blocker = { action: localizedText('readPhone'), outcome: code };
        }
        return;
      }
      const { frame, modelFrame, textStatus, screenText, matched } = captured;
      if (screenText.size) available(view, screenText, captured.ocrView);
      const location = locate && captured.ocrImage
        ? await locator.resolve(lookup, captured.ocrImage, view, nativeControls.icons, bounded) : undefined;
      if (location?.target) matched.set(location.ref, location.target);
      const locationStatus = location?.status;
      // A planner can reject images while a separate locator still accepts
      // them. Keep the checked frame available for a read-only lookup.
      const noEvidence = visualFallback && !frame && !captured.readable && !matched.size;
      const lookupOnly = noEvidence && canLocate && !locate && !!captured.ocrImage;
      if (noEvidence && !lookupOnly && (!locationStatus || !sendImage))
        return partial('SCREEN_TEXT_UNAVAILABLE', localizedText('noVisualEvidence'), true);
      const channelVerified = !!channelQuery && visualFallback &&
        await videoSearchMatches(view, captured.ocrImage, channelQuery, bounded, recognizeText);
      if (channelQuery && channelVerified) {
        proof.search = channelQuery;
        proof.searchApp = view.app;
        plan.observe(view, proof);
      }
      // Explicit inspection is scoped to one observation. A later page with
      // readable native labels should not inherit a slow OCR pass.
      inspectTextInApp = '';
      const { native, pixels, unchanged } = await tracker.observe(identity, view, captured, preview);
      const icons = nativeControls.icons;
      const centers = [...icons.values()];
      const missedIcon = visualMiss?.icon;
      const sameIcon = missedIcon && centers.some(p => p.x === missedIcon.x && p.y === missedIcon.y);
      // A playing video can change completely behind a stationary toolbar.
      const tryAlternative = visualMiss?.tryAlternative && visualMiss.page === page && frame &&
        (sameIcon || (pixels && !swipePreviewChanged(visualMiss.preview, pixels)));
      const observation = {
        app: view.app,
        visualFallback: visualFallback || undefined,
        visualMotion: view.visualMotion,
        videoSearch: channelQuery ? { query: channelQuery, verified: channelVerified } : undefined,
        requiredApp: !inCollectionApp ? plan.collectionAppName : undefined,
        taskProgress: plan.progress,
        collectionReady: milestones?.collection && !milestones.remaining.length || undefined,
        activeItem,
        resumed: previous && { lastAction: previous.lastAction },
        readOnly: intent.readOnly || undefined,
        observeOnly: intent.observeOnly || undefined,
        unconfirmedApp: goals.unconfirmedApp,
        singleSwipe: swipeRequest ? { remaining: single.start ? 0 : 1, readback: single.report?.answer } : undefined,
        verifiedInput,
        visibleEditor: focusTarget?.point,
        focusedEditor: focused && { cursor: focused.cursor, focusConfirmed: justFocused || undefined },
        lastInserted: insertion?.text,
        unverifiedInput: unverifiedInput || undefined,
        appTitle: view.controls
          .find((n) => n.role === 'XCUIElementTypeApplication')
          ?.labels[0]?.slice(0, 140),
        controls,
        videoPlayer: player ? { title: player.title.slice(0, 140), state: player.state, evidence: player.evidence } : undefined,
        searchTask: offeredSearch && { ...offeredSearch, actual: form?.field.value, verified: searchEvidence },
        newLabelRefs: newLabelRefs.length ? newLabelRefs : undefined,
        observationId: token,
        textStatus,
        locationStatus,
        visualIconCenters: (frame || canLocate) && centers.length ? centers.map(normalizedCenter) : undefined,
        screenText: [
          ...[...matched].map(([ref, { label, x, y, located }]) =>
            ({ ref, text: label, x, y, source: located ? 'located' : 'matchedIcon' })),
          ...[...screenText].map(([ref, line]) => ({ ref, ...line })),
        ],
      };
      const decision = {
        tryAlternative: !!tryAlternative, capabilities, swipeRequest, player: !!player,
        focusEditor: !!focusTarget, focusedInput: !!focused && !insertion,
        form: !!form || !!blockedForm, sendImage, inspectScreen, useNativeView, swipeSpent: !!single.start,
      };
      const offered = conversationTools(token, platform, nativeControls, captured, decision,
        plan.findingTargets(view, targets), collection && !route.seekingStart ? { active: activeItem, needsReviews: collection.needsReviews } : undefined).filter(t =>
          (!noEvidence || ['inspect_screen', 'wait', 'ask_user'].includes(t.function.name)) &&
          (inCollectionApp || t.function.name !== 'input_text') &&
          (!blockedForm || t.function.name !== 'verified_search') &&
          (!keyboardUnavailable || t.function.name !== 'dismiss_keyboard'));
      const actions = ranked ? rankedRecoveryTools(offered, ranked, inCollectionApp,
        !!plan.completedSearch, route.orderUnverified || route.seekingStart, nativeControls, searchEntry(view)) : offered;
      const modelTools = locationTools(token, actions, locationScope,
        canLocate && !locate && !useNativeView && !tryAlternative, location?.ref);
      const local = consultGuide || routeMisses >= 2 || tracker.repeating ? undefined :
        ranked && !plan.completedSearch && !goals.pendingEvidence
        ? route.enter(ranked.app, inCollectionApp, view, nativeControls, modelTools, token,
          lookup.auto ? location?.ref : undefined)
        : automatic && collection && (!unchanged || route.seekingStart || routeJustAdvanced)
          ? route.next(plan, session, activeItem, view, platform, nativeControls, offered, token) : undefined;
      // Let transitions settle. If the native route cannot advance, give
      // the model a fresh, scoped navigation decision in this same turn.
      if (ranked && !local && !recovering) {
        await sleep(screenTransitionDelays[settling++], undefined, { signal: bounded });
        return;
      }
      if (local) settling = 0;
      else routeMisses = 0;
      const nextDecision = tracker.repeating
        ? 'Repeated navigation without a verified milestone. Choose a different route using current evidence.'
        : decisionHint({ ...decision, unchanged, blocker, visualPoint: !!visualPoint });
      const metadata = {
        dialogue: context,
        ...(guidance && { guidance: { name: guidance.name, markdown: guidance.markdown } }),
        rankedSearch: ranked,
        platform,
        unchangedAfterActions: unchanged || undefined,
        savedNotes: plan.progress?.collection ? [] : plan.progress?.count ? plan.findings : [...notes],
        lastBlocker: blocker && { action: blocker.action, outcome: blocker.outcome },
        modelReplyHint: replyHint(replyIssue),
        nextDecision: ranked ? [route.orderUnverified
          ? 'Return toward earlier results until a previously saved row is visible. Do not skip unseen rows.'
          : chooseEditor && !blockedForm
          ? 'Back exposed a search editor. Use verified_search only for app-wide search. If this is a nested search, go back again.'
          : blockedForm || searchFailure
          ? 'The previous search route did not yield a verified list. Back out of any item-specific search or detail view to the app-wide results or home screen.'
          : 'Choose the next safe navigation step. Return from a completed detail page to the same list. The host verifies the search and saves titles automatically.', nextDecision].filter(Boolean).join(' ')
          : requestedFinishTool
          ? 'Use finish with evidence only if every goal is verified. Otherwise continue with a fresh action.'
          : collection && !tracker.repeating
            ? [collectionHint(collection, activeItem), nextDecision].filter(Boolean).join(' ') : nextDecision,
      };
      return { round: {
        view, local, frame, observation, metadata, modelTools, modelFrame, token, scoped,
        collection, targets, lastInput, verifiedInput, tryAlternative, screenText, matched, useNativeView,
        form, offeredSearch, icons, focusTarget, focused, activeItem, player, captured, native, page, pixels, tappable, sendImage,
      } };
    }
    type Round = Extract<Awaited<ReturnType<typeof observeRound>>, { round: unknown }>['round'];

    async function decideRound({ local, frame, observation, metadata, modelTools, modelFrame, token }: Round) {
      if (!local) activity?.(localizedText(frame ? 'modelObserving' : 'choosingNextStep'));
      let response;
      try {
        if (!local) response = await loop.nextProjected((history, limit, previous) =>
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
          throw error;
        }
        if (!frame || !['MODEL_HTTP_400', 'MODEL_HTTP_415', 'MODEL_HTTP_422'].includes(code))
          throw error;
        imageIssue = 'The endpoint rejected image input.';
        progress(localizedText('imageRejected'), 'observed');
        return;
      }
      replyIssue = undefined;
      checkTime();
      pendingDecision = response?.decision;
      const choice = local ?? response!.decision;
      const reply = response?.decision.reply;
      return { choice, reply };
    }
    type Selection = NonNullable<Awaited<ReturnType<typeof decideRound>>>;

    async function act(round: Round, { choice, reply }: Selection): Promise<ConversationResult | undefined> {
      let { view } = round;
      const {
        local, frame, collection, targets, lastInput, verifiedInput, tryAlternative, screenText, matched, useNativeView,
        form, offeredSearch, icons, focusTarget, focused, activeItem, player, captured, native, page, pixels, tappable, sendImage,
      } = round;
      const { name } = choice;
      const ending = !!reply && (!reply.tool_calls.length ||
        (reply.tool_calls.length === 1 && ['finish', 'finish_visual'].includes(name)));
      const a = choice.args;
      if (collection && (ending || name === 'ask_user')) {
        progress(localizedText('collectionIncomplete'), 'FINDINGS_INCOMPLETE');
        return partial('FINDINGS_INCOMPLETE');
      }
      // Share the normal finish read with any outstanding checks. Before
      // navigating away, retain proof of a completed intermediate result.
      const mayLeave = !choice.rejected && !['wait', 'ask_user', 'inspect_screen', 'read_screen_text', 'locate', 'save_finding', 'save_item'].includes(name);
      const launchTarget = goals.unconfirmedApp;
      const cited = targets.get(a.evidence);
      const awaitingSwitch = cited && goals.waitingForSwitch(view, cited.node);
      const beforeLeaving = mayLeave && !ending && plan.switchChecks(view).some(c => !recordedReadings.has(checkKey(view, c)));
      const finishView = (ending && goals.pendingEvidence) ||
        beforeLeaving || (mayLeave && (goals.pendingSwitch || goals.inputs.hasResult(view))) ||
        (ending && reply?.tool_calls.length && (searchRequest || pendingSearchSubmit || plan.progress))
        ? await recheck(view) : undefined;
      // Once a subsequent action can be recorded the launch slot has expired.
      if (!ending && (mayLeave || name === 'wait')) pendingLaunch = undefined;
      if (ending && goals.unconfirmedApp) return incompleteLaunch(finishView?.app ?? view.app)!;
      const lateWrite = finishView && lastInput && !verifiedInput &&
        hasWrittenValue(lastInput.before, finishView, lastInput.field, lastInput.selector.label, lastInput.text);
      if (lateWrite && lastInput && finishView && !goals.inputs.pendingSearch) {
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
        if (cited && ((awaitingSwitch && !goals.pendingSwitch) || updated)) {
          const [node, other] = matchingControls(finishView, cited.selector);
          if (node && !other && ((awaitingSwitch && node.checked !== cited.node.checked) ||
              (updated && node.value === lastInput?.text))) {
            targets.set(a.evidence, { node, selector: cited.selector });
            view = finishView;
          }
        }
      }
      if (ending && swipeRequest && !single.start)
        return blocker?.outcome === 'SWIPE_BASELINE_UNAVAILABLE'
          ? partial(blocker.outcome, localizedText('missingOriginalItem'))
          : partial('SWIPE_NOT_DISPATCHED', localizedText('missingSwipe'));
      if (ending && swipeRequest?.followingAction && single.report && !single.followed)
        return partial('TASK_INCOMPLETE', localizedText('followUpNotRun', { answer: single.report.answer }));
      if (reply && !reply.tool_calls.length) {
        if (searchRequest && !searchEvidence) return incompleteSearch(view, searchRequest);
        const unmet = unmetGoal(finishView ?? view);
        if (unmet) return unmet;
        requestedFinishTool = !!(searchEvidence || finishView);
        return partial('FINISH_EVIDENCE_REQUIRED');
      }
      requestedFinishTool = false;
      let outcome = choice.rejected;
      let issue: FindingResult['issue'];
      if (name === 'swipe' && swipeRequest && single.start && outcome === 'TOOL_UNAVAILABLE')
        outcome = 'SWIPE_LIMIT_REACHED';
      let description = name, dispatchKey = 'action';
      let verifiedPause: { tapped: boolean; evidence: string } | undefined;
      let attemptedInput: InputTarget | undefined;
      let verifiedGoals: ReturnType<ConversationGoals['verify']> | undefined;
      if (tryAlternative && visualMiss) visualMiss.tryAlternative = false;
      if (!outcome) {
        if (name === 'swipe') dispatchKey = a.direction;
        if (searchRequest && ending && finishView) {
          if (!searchEvidence) return incompleteSearch(finishView, searchRequest);
          const current = finishView.app === searchEvidence.app ? searchField(finishView) : undefined;
          const lastWasSearch = lastDispatch === JSON.stringify([searchEvidence.app, 'verifiedSearch', searchEvidence.query]);
          const header = searchStart && searchResultHeader(finishView, searchStart, searchEvidence.query);
          if ((current || lastWasSearch) && (!header || (searchRequest.firstResult
            ? firstSearchResult(finishView, header) !== searchEvidence.first
            : !header.editable && !searchResultMarker(finishView, searchStart!, searchEvidence.query)))) {
            const failure = { reason: 'SEARCH_RESULTS_UNVERIFIED' as const, actual: current?.value };
            return { status: 'needs_review', reason: failure.reason, answer: searchFailureMessage(searchRequest, failure, language), modelCalls: loop.modelCalls };
          }
          if (searchEvidence.first && (!a.message.includes(searchEvidence.first) || !a.message.includes(searchEvidence.query)))
            a.message = lastWasSearch ? searchReport(searchEvidence, language) : a.message + '\n' + searchReport(searchEvidence, language);
        }
        const target = targets.get(a.target || a.evidence);
        const visual = screenText.get(a.target || a.evidence);
        const known = name === 'tap' ? matched.get(a.target) : undefined;
        if (name === 'finish' && useNativeView && target) {
          // A failed visual route can be superseded by a newly exposed native result.
          const previous = missingDispatches.get('action')?.previousVisualTargets;
          if (previous && !previous.has(JSON.stringify(target.selector))) missingDispatches.delete('action');
        }
        const missing = lastMissing();
        if ((name === 'finish' || name === 'finish_visual') && missing)
          return partial(missing.outcome);
        if (name === 'input_text' && target) {
          attemptedInput = { app: view.app, selector: target.selector, text: a.text };
          dispatchKey = JSON.stringify(['input', view.app, target.selector, a.text]);
        }
        if (name === 'verified_search' && form && offeredSearch)
          dispatchKey = JSON.stringify(['input', view.app, form.input, offeredSearch.query]);
        const requestedPoint = known ?? { x: a.x, y: a.y };
        const hit = name === 'tap_visual' || known?.located ? topControlAt(view, requestedPoint) : undefined;
        const icon = hit && icons.get(hit);
        const visualTarget = icon ?? requestedPoint;
        const queryEdit = goals.inputs.pendingSearch;
        const pending = pendingSearchSubmit ?? (queryEdit && { app: queryEdit.before.app, query: queryEdit.text });
        let queryView: View | undefined;
        let queryButton: Control | undefined;
        let checkTarget = available;
        if (round.scoped && known?.located) {
          const scope = round.scoped;
          checkTarget = fresh => {
            available(fresh);
            if (fresh.app !== view.app || !scope.accepts(fresh, visualTarget)) throw Error('STALE_OBSERVATION');
          };
        } else if (ranked && !plan.completedSearch && name === 'tap' && target) {
          checkTarget = fresh => {
            available(fresh);
            const matches = matchingControls(fresh, target.selector);
            if (matches.length !== 1 || searchEntry(fresh) !== matches[0]) throw Error('STALE_OBSERVATION');
          };
        } else if (pending) {
          const field = view.app === pending.app && searchField(view);
          const buttons = field && submitButtons(view, field);
          const submit = buttons && buttons.length === 1 && buttons[0];
          const point = name === 'tap_visual' ? visualTarget : name === 'tap' ? visual ?? known : undefined;
          if (submit && ((name === 'tap' && target?.node === submit) ||
            (point && containsPoint(submit.bounds, pointInView(view, point))))) {
            if (queryEdit?.submitted) return unmetGoal(view)!;
            // Other controls, including matching suggestions, can still repair the query.
            checkTarget = fresh => {
              available(fresh);
              queryView = fresh.app === pending.app ? fresh : undefined;
              const input = queryView && searchField(queryView);
              const buttons = input && submitButtons(fresh, input);
              if (!input || buttons?.length !== 1 || input.value !== pending.query)
                throw Error('SEARCH_NOT_SUBMITTED');
              queryButton = buttons[0];
            };
          }
        }
        const deferVisualSubmit = () => queryView && queryButton && goals.inputs.selected(queryView, queryButton);
        if (name === 'finish' && a.evidence === 'foreground' && asksBluetoothState(request))
          return partial('BLUETOOTH_STATE_UNVERIFIED', localizedText('bluetoothUnknown'));
        if (ending) {
          const fresh = finishView ?? view;
          if (channelQuery && view.visualFallback) {
            if (!round.observation.videoSearch?.verified)
              return partial('SEARCH_RESULTS_UNVERIFIED', localizedText('resultQueryUnconfirmed', { query: channelQuery }).trim());
            guardObservation(identity, view, { kind: 'check' }, available)(fresh);
          }
          const hits = target && matchingControls(fresh, target.selector);
          const checked = checkPlan(fresh, hits?.length === 1 ? hits[0] : undefined);
          if (checked.unmet) return checked.unmet;
          verifiedGoals = checked.result;
          if (verifiedGoals?.answer) a.message = verifiedGoals.answer;
          if (needsTransition && tracker.stillAtStart && !proof.launch && !previous)
            return partial('TASK_INCOMPLETE', localizedText('goalMissing'), true);
        }
        if (name === 'locate') description = localizedText('locateTarget');
        else if (name === 'inspect_screen') description = localizedText('inspect');
        else if (name === 'save_finding' || name === 'save_item') description = localizedText('savingFinding');
        else if (name === 'pause_video_center') description = localizedText('pauseVideoCenter');
        else if (name === 'verified_search' && offeredSearch)
          description = localizedText('verifySearch', { query: offeredSearch.query });
        else if (known || name === 'tap_visual')
          description = localizedText('tapVisual', { label: known?.label ?? a.label.trim().slice(0, 48) });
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
        else if (name === 'ask_user') description = localizedText('ask');
        else if (name === 'wait') description = localizedText('wait');
        activity?.(description);
        // A recording must verify an intermediate reading while its control
        // is still visible. It may disappear permanently after navigation.
        if (beforeLeaving && finishView) {
          for (const check of plan.switchChecks(finishView)) {
            const key = checkKey(finishView, check);
            if (recordedReadings.has(key)) continue;
            await record(recordStep(finishView, { action: 'check', ...check.selector }, check.node));
            recordedReadings.add(key);
            if (!hasSpace()) throw Error('RECORDING_FULL');
          }
        }
        // Compound operations own their dispatches. Native commands mark
        // themselves in flight only after the live lock and target checks.
        if (mayLeave && !ending && (name === 'verified_search' || name === 'pause_video_center' ||
            name === 'tap_visual' || known || (name === 'tap' && visual))) checkpoint(true);
        try {
          if (name === 'focus_editor' && focusTarget) {
            checkpoint(true);
            await focusEditor(device, identity, view, focusTarget, bounded);
            pendingFocus = { app: view.app, id: focusTarget.id, window: focusTarget.window };
            const command = { action: 'focusEditor', id: focusTarget.id, window: focusTarget.window };
            await record(recordStep(view, command));
            lastDispatch = JSON.stringify([view.app, command]);
            outcome = 'dispatched';
          } else if (name === 'input_focused' && focused && device.focusedInput) {
            if (!validFocusedText(a.text)) throw Error('INVALID_INPUT_TEXT');
            const fresh = await observe(device, bounded);
            guardObservation(identity, view, { kind: 'check' }, checkTarget)(fresh);
            checkpoint(true);
            await device.focusedInput.insert(fresh, focused, a.text, bounded);
            const { window, fieldId, inputType, cursor } = focused;
            const command = { action: 'inputFocused', window, fieldId, inputType, cursor, text: a.text };
            await record(recordStep(fresh, command));
            insertion = { identity: focused.identity, app: view.app, window, text: a.text };
            lastDispatch = JSON.stringify([view.app, command]);
            outcome = 'dispatched';
          } else if ((name === 'save_finding' && target) || name === 'save_item') {
            const args = a as ItemArgs;
            const usesOCR = name === 'save_item' && itemRefs(args).some(ref => screenText.has(ref));
            const reread = usesOCR ? await inspectFrame(device, identity, view, bounded, {
              inspectScreen: true, sendImage: false, recognizeText,
            }) : undefined;
            const fresh = reread?.ocrView ?? await observe(device, bounded);
            available(fresh, reread?.screenText, reread && view);
            const saved = name === 'save_item'
              ? saveItem(plan, session, args, targets, view, fresh, activeItem, usesOCR ? screenText : undefined, reread?.screenText)
              : plan.saveFinding(view, target!.node, fresh);
            outcome = saved.outcome;
            issue = saved.issue;
            description = await recordFinding(fresh, saved, target?.node.labels[0] ?? visual?.text ?? activeItem ?? '',
              name === 'save_item') ?? description;
          } else if (name === 'locate') {
            locator.request(page, a.description.trim());
            outcome = 'observed';
          } else if (name === 'read_screen_text' || name === 'inspect_screen') {
            inspectTextInApp = view.app;
            outcome = 'observed';
          } else if (name === 'verified_search' && form && offeredSearch) {
            searchStart = searchBaseline(view, form.field);
            const evidence = await executeVerifiedSearch(device, identity, view, offeredSearch, bounded,
              searchRecovery(view, form.field, !!ranked));
            if ('reason' in evidence) {
              progress(description, evidence.reason);
              return { status: 'needs_review', reason: evidence.reason, answer: searchFailureMessage(offeredSearch, evidence, language), modelCalls: loop.modelCalls };
            }
            confirmInput(view, form.input, evidence.query);
            searchFailure = undefined;
            searchEvidence = { ...evidence, app: view.app };
            proof.search = evidence.query;
            proof.searchApp = view.app;
            if (pendingSearchSubmit?.app === view.app && pendingSearchSubmit.query === evidence.query) pendingSearchSubmit = undefined;
            await record(recordStep(view, { action: 'verifiedSearch', ...offeredSearch }));
            lastDispatch = JSON.stringify([view.app, 'verifiedSearch', evidence.query]);
            outcome = 'dispatched';
            if (a.next === 'report' && (!swipeRequest || single.report) && !plan.progress?.count) {
              progress(description, outcome);
              missingDispatches.delete('action');
              missingDispatches.delete(dispatchKey);
              reachedMilestone();
              const missed = lastMissing();
              if (missed) return partial(missed.outcome);
              return checkPlan(goals.pendingEvidence || plan.progress ? await recheck(view) : view).unmet ??
                { status: 'succeeded', answer: searchReport(evidence, language), modelCalls: loop.modelCalls };
            }
          } else if (name === 'pause_video_center' && player) {
            verifiedPause = await pauseVideoCenter(device, identity, view, player.key, bounded);
            await record(recordStep(view, { action: 'pauseVideoCenter', item: player.key }));
            description = localizedText(verifiedPause.tapped ? 'tappedVideoCenter' : 'videoAlreadyPaused', {
              evidence: verifiedPause.evidence,
            });
            outcome = verifiedPause.tapped ? 'dispatched' : 'observed';
          } else if (known || (frame && (name === 'tap_visual' || name === 'finish_visual'))) {
            const tap = name !== 'finish_visual';
            const label = known?.label ?? (tap ? a.label : a.message).trim();
            if (!label) throw Error('INVALID_ARGUMENTS');
            const anchor = known?.anchor ?? await imageTarget(frame!, visualTarget);
            const signature = JSON.stringify([view.app, view.window, anchor]);
            if (tap && signature === lastDispatch) outcome = 'NO_PROGRESS';
            else {
              const fresh = finishView ?? await observe(device, bounded);
              const scope = icon || known?.located ? { kind: 'visualTap' as const, point: visualTarget } : { kind: 'check' as const };
              guardObservation(identity, view, scope, checkTarget)(fresh);
              const livePoint = tap ? { ...visualTarget, bounds: icon ? hit?.bounds : undefined, fixed: known?.located } : undefined;
              await executeImageTarget(device, identity, fresh, anchor, tap, bounded, livePoint);
              if (!tap) for (const check of verifiedGoals?.checks ?? [])
                await record(recordStep(fresh, { action: 'check', ...check.selector }, check.node));
              if (!tap || !deferVisualSubmit()) await record(
                recordStep(fresh, {
                  action: tap ? 'tapImage' : 'checkImage',
                  label: label.slice(0, 100),
                  anchor,
                }),
              );
              if (!tap) {
                progress(description, 'observed');
                return { status: 'succeeded', answer: label, modelCalls: loop.modelCalls };
              }
              lastDispatch = signature;
              outcome = 'dispatched';
            }
          } else if (name === 'tap' && visual) {
            const command = { action: 'tapScreenText', text: visual.text };
            const signature = JSON.stringify([
              observationId(identity, view, { kind: 'check' }),
              command,
            ]);
            if (signature === lastDispatch) outcome = 'NO_PROGRESS';
            else {
              const fresh = await observe(device, bounded);
              guardObservation(identity, view, { kind: 'check' }, checkTarget)(fresh);
              await executeTextTarget(device, identity, fresh, visual.text, 'tap', bounded, recognizeText);
              if (!deferVisualSubmit()) await record(recordStep(fresh, command));
              lastDispatch = signature;
              outcome = 'dispatched';
            }
          } else if (name === 'ask_user' || name === 'finish' || name === 'wait') {
            const fresh = finishView ?? await observe(device, bounded);
            bounded.throwIfAborted();
            guardObservation(
              identity,
              view,
              { kind: 'check', selector: target?.selector },
              screenAvailable,
            )(fresh);
            if (name === 'wait') {
              await sleep(650, undefined, { signal: bounded });
              if (!ranked) await record(recordStep(fresh, { action: 'pause' }));
              outcome = 'dispatched';
            } else if (!a.message.trim()) outcome = 'EMPTY_MESSAGE';
            else {
              if (name === 'finish') {
                if (visual)
                  await executeTextTarget(device, identity, fresh, visual.text, 'check', bounded, recognizeText);
                const command = visual
                  ? { action: 'checkScreenText', text: visual.text }
                  : { action: 'check', ...target?.selector };
                // A foreground receipt alone would omit the measured value from the demonstration.
                const checks = verifiedGoals?.checks ?? [];
                for (const check of checks)
                  await record(recordStep(fresh, { action: 'check', ...check.selector }, check.node));
                if (visual || (target ? !checks.some(c => matchingControls(fresh, target.selector).includes(c.node))
                  : !checks.length && fresh.app !== lastHomeApp)) await record(recordStep(fresh, command, target?.node));
                progress(description, 'observed');
              }
              if (name === 'ask_user' && plan.progress?.collection)
                return partial('TASK_INCOMPLETE', a.message.trim(), true);
              return {
                status: name === 'finish' ? 'succeeded' : 'needs_review',
                replyRequested: name === 'ask_user',
                answer: a.message.trim(),
                ...(name === 'finish' && verifiedGoals?.items && { items: verifiedGoals.items }),
                modelCalls: loop.modelCalls,
              };
            }
          } else {
            const result = await dispatcher.dispatch(name, a, description, view, {
              target, captured, native, page, pixels, checkTarget, lastDispatch, beforeDispatch: () => checkpoint(true),
              rankedScroll: local?.rankedScroll ?? (ranked && !local && name === 'swipe' ? 0.16 : undefined),
            });
            outcome = result.outcome;
            if (name === 'swipe' && outcome === 'dispatched' && !plan.progress?.count && a.note?.trim()) notes.add(a.note.trim());
            if (result.matches) {
              progress(description, outcome);
              return partial(outcome, localizedText('ambiguousApp', {
                name: a.name, ids: result.matches.slice(0, 5).join(', '),
              }), true);
            }
            if (outcome === 'observed') description = localizedText('verifyExistingInput');
            pendingInput = result.pendingInput;
            if (attemptedInput && target && (outcome === 'dispatched' || outcome === 'observed'))
              goals.inputs.defer({ before: view, field: target.node, selector: target.selector, text: a.text }, searchInstruction, true);
            pendingLaunch = result.pendingLaunch;
            if ((name === 'open_app_by_name' || name === 'launch_app') && goals.unconfirmedApp)
              proof.launch = { name: a.name ?? a.app, app: goals.unconfirmedApp };
            labelsBeforeSwipe = result.priorLabels;
            if (result.signature) lastDispatch = result.signature;
            if (result.home) {
              lastHomeApp = result.home;
              if (standaloneHome) {
                bounded.throwIfAborted();
                progress(description, 'observed');
                return unmetGoal(goals.pendingEvidence ? await recheck(view) : view) ??
                  { status: 'succeeded', answer: localizedText('returnedHome'), modelCalls: loop.modelCalls };
              }
            }
          }
          if (queryView && outcome === 'dispatched') pendingSearchSubmit = undefined;
        } catch (e) {
          const code = reason(e);
          if (name === 'input_focused' && code === 'INPUT_NOT_VERIFIED') {
            progress(description, code);
            return partial('INPUT_NOT_VERIFIED', localizedText('unverifiedInput'), true);
          }
          if (code === 'ACTION_OUTCOME_UNKNOWN' && name === 'swipe' && single.start && !single.report) {
            progress(description, code);
            let current;
            try { current = visibleSwipeItem(await observe(device, bounded), single.start); }
            catch { /* Preserve the unknown dispatch receipt even on cancellation. */ }
            return { status: 'needs_review', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText('swipeReceiptLost') + (current ? localizedText('currentlyReading', { text: current }) : '') };
          }
          if (code === 'COMMENT_PANEL_STILL_OPEN' || code === 'COMMENT_CLOSE_UNCONFIRMED') {
            progress(description, code);
            return { status: 'needs_review', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText(code === 'COMMENT_PANEL_STILL_OPEN' ? 'commentsStillOpen' : 'commentCloseUnconfirmed') };
          }
          if (code === 'SEARCH_NOT_SUBMITTED' && pending) {
            progress(description, code);
            return incompleteSearch(queryView, { query: pending.query, firstResult: false });
          }
          if (name === 'pause_video_center' &&
            ['VIDEO_PAUSE_UNCONFIRMED', 'STALE_OBSERVATION', 'SCREENSHOT_GEOMETRY_MISMATCH', 'INVALID_PNG', 'FOREGROUND_WINDOW_AMBIGUOUS'].includes(code)) {
            progress(description, code);
            return {
              status: 'needs_review', reason: code, modelCalls: loop.modelCalls,
              answer: localizedText(code === 'VIDEO_PAUSE_UNCONFIRMED' ? 'pauseUnconfirmed' : 'playerUnverified'),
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
      if (outcome === 'dispatched' && name !== 'wait') lastAction = name;
      checkpoint();
      choice.commit({ outcome: outcome!, issue, verifiedPause });
      pendingDecision = undefined;
      if (local) routeMisses = outcome === 'dispatched' || outcome === 'observed' ? 0 : routeMisses + 1;
      if (outcome === 'SWIPE_LIMIT_REACHED') {
        await retryDelay(++retries, deadline, bounded);
        return;
      }
      if (single.report && outcome === 'dispatched' && name !== 'wait' && name !== 'swipe') single.followed = true;
      if (attemptedInput && (outcome === 'dispatched' || outcome === 'observed')) {
        confirmInput(view, attemptedInput.selector, attemptedInput.text);
        if (outcome === 'observed') blocker = lastMissing();
      }
      if (outcome === 'dispatched' && name !== 'wait') {
        if (ranked && !local) route.modelMoved(name);
        if (name === 'back') returningToList = true;
        if (name === 'tap' || name === 'verified_search') returningToList = false;
        plan.collectionMoved(view, name, targets.get(a.target)?.node, lastHomeApp);
        if (collection) {
          const node = targets.get(a.target)?.node;
          session.moved(view, name, node?.labels[0] ?? screenText.get(a.target)?.text, collection.items, node);
        }
        if (name !== 'home') lastHomeApp = undefined;
        proof.home = lastHomeApp;
        // Navigation alone never clears a missed swipe in another direction.
        missingDispatches.delete('action');
        missingDispatches.delete(dispatchKey);
        blocker = lastMissing();
        visualMiss = undefined;
      } else if (outcome !== 'observed' && outcome !== 'dispatched') {
        blocker = { action: description, outcome: outcome! };
        blocker.navigation = name === 'swipe' || (!!collection && ['tap', 'back', 'tap_visual'].includes(name));
        if (outcome === 'INPUT_TARGET_CHANGED') blocker.replacedField = attemptedInput;
        if (name === 'tap_visual' && outcome === 'VISUAL_TARGET_UNCLEAR')
          blocker.previousVisualTargets = new Set([...targets.values()].map(t => JSON.stringify(t.selector)));
        if (!['INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED', 'SWITCH_STATE_UNVERIFIED', 'APP_NOT_FOREGROUND', 'APP_LAUNCH_ALREADY_ATTEMPTED'].includes(outcome!) &&
          ((!ranked && name === 'dismiss_keyboard') ||
            ['swipe', 'tap', 'tap_visual', 'input_text', 'focus_editor', 'input_focused', 'back', 'launch_app', 'open_app_by_name', 'home'].includes(name))) {
          missingDispatches.delete(dispatchKey);
          missingDispatches.set(dispatchKey, blocker);
        }
        // The cited result became stale during the decision. Read the new
        // page's controls first without replaying the navigation or forcing OCR.
        if ((name === 'finish' || (collection && tappable.length)) && outcome === 'STALE_OBSERVATION') inspectTextInApp = '';
        else if (
          name !== 'input_text' && name !== 'input_focused' && (name !== 'swipe' || sendImage || !tappable.length) &&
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
      if (outcome === 'dispatched' || outcome === 'observed') retries = 0;
      else await retryDelay(++retries, deadline, bounded);
    }

    // Retry from a fresh observation, keeping the evidence, action receipts,
    // history, recording and deadline for the entire turn.
    return await runConversationGraph<Round, Selection, ConversationResult>({
      checkTime, observe: observeRound, decide: decideRound, act,
      retryResult(result) {
        if (inTopicRoute || result.status !== 'needs_review' || !result.reason || direct || (single.start && !single.report) ||
            (result.replyRequested && (result.reason === 'SCREEN_TEXT_UNAVAILABLE' || isTransientObservation(result.reason))) ||
            !recoverable(result.reason)) return;
        if (result.reason.startsWith('SEARCH_')) searchFailure = result.answer;
        return result.reason;
      },
      retryError(error) {
        const code = reason(error);
        // The video graph owns its own retries and the ordered prefix.
        if (inTopicRoute || direct || (single.start && !single.report) ||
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
  } catch (e) {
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
    if (code === 'TIME_BUDGET') return partial(code, undefined, !!plan.progress?.count);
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
    if (isTransientObservation(code))
      return partial(code, localizedText('unstableScreen'), true);
    return {
      status: code === 'SENSITIVE_OR_BLOCKED_SCREEN' ? 'needs_review' : 'failed',
      reason: code,
      modelCalls: loop.modelCalls,
    };
  }
}
