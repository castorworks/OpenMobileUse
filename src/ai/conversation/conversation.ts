import { searchFailureMessage, searchReport } from './search-report.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { conversationTools } from './tools.js';
import { decisionHint, replyHint } from './prompts.js';
import { conversationContext } from './context.js';
import { AgentTurn } from '../loop/turn.js';
import type { Decide } from '../loop/protocol.js';
import { conversationLanguage, conversationText, type ConversationTextKey } from './i18n.js';
import { screenControls, topControlAt, visualIcons, inspectFrame } from './perception.js';
import { ConversationProgress, availableRoutes } from './progress.js';
import { nativeDispatcher, type PendingInput, type PendingLaunch, type SingleSwipe } from './dispatch.js';
import { GoalVerifier } from './goal-verifier.js';
import { ConversationGoals, conversationSearch, type GoalProof } from './goals.js';
import { parseSkillInvocation } from '../../automation/workflows/discovery.js';
import { ConversationPolicy } from './policy.js';
import { continuing, type Continuation } from './continuation.js';
import { asksBluetoothState } from '../../features/bluetooth/task.js';
import { SkillTurn, type ConversationSkills, type SkillReceipt } from './skills.js';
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
import { reason } from '../../execution/observation.js';
import { isTargetUnavailable, isTransientObservation, readObservation } from '../../execution/observation.js';
import {
  checkDeviceLock,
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
type InputTarget = { app: string; selector: Selector; text: string };
type BlockedAction = {
  action: string;
  outcome: string;
  replacedField?: InputTarget;
  previousVisualTargets?: Set<string>;
};
const iterationLimit = 1000;
export const conversationTimeLimitMs = 10 * 60_000;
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
  skills?: ConversationSkills,
  continuation?: Continuation,
) {
  const deadline = Date.now() + conversationTimeLimitMs;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(conversationTimeLimitMs)]);
  const loop = new AgentTurn(decide, deadline, () => bounded.throwIfAborted());
  const context = dialogue.slice();
  const previous = continuing(context.at(-1)?.user ?? '') ? continuation?.previous : undefined;
  if (previous) context[context.length - 1] = { user: previous.request };
  const language = conversationLanguage(context);
  const localizedText = (key: ConversationTextKey, values?: Record<string, string>) => conversationText(language, key, values);
  const request = context.at(-1)?.user ?? '';
  if (previous?.review)
    return { status: 'needs_review', reason: 'RESUME_REVIEW_REQUIRED', modelCalls: 0,
      answer: localizedText('resumeReview'), replyRequested: true };
  let pinned: ReturnType<typeof parseSkillInvocation>;
  try { pinned = parseSkillInvocation(request); }
  catch {
    return { status: 'needs_review', reason: 'INVALID_SKILL_ARGUMENTS', modelCalls: 0,
      answer: localizedText('skillArguments'), replyRequested: true };
  }
  // Do not feed data from earlier local-only invocations to a provider.
  for (let index = 0; index < context.length - 1; index++) {
    const previous = context[index];
    if (/^(?:运行\s*|run\s+)[a-z][\w.-]*@\d+/i.test(previous.user.trim()))
      context[index] = { ...previous, user: previous.user.split('@')[0] };
  }
  let searchTurn = context.length - 1;
  while (searchTurn > 0 && context[searchTurn - 1].reason === 'SEARCH_NOT_SUBMITTED' &&
    /^(?:继续|重试|再试一次|continue|retry)[。！!.]?$/i.test(context[searchTurn].user.trim())) searchTurn--;
  const searchInstruction = pinned ? '' : context[searchTurn]?.user ?? '';
  const quickSearch = !previous && !pinned && /^(?:搜索(?:一下)?\s*|search\s+(?:for\s+)?)(?:「[^」]+」|“[^”]+”|"[^"]+"|[\p{L}\p{N}_-]{1,40})[。.!！]?$/iu.test(request.trim()) &&
    !/然后|接着|并|之后|再|不要|不许|禁止|勿/.test(request) ? conversationSearch(request) : undefined;
  const swipeRequest = !pinned ? singleSwipeRequest(request) : undefined;
  const standaloneHome = /^(?:请\s*)?(?:帮我\s*)?(?:返回到?|回到?|退出到)(?:手机)?(?:桌面|主屏幕)[。！.!]?$/.test(request.trim());
  const single: SingleSwipe = {};
  const goals = new GoalVerifier();
  const plan = new ConversationGoals(searchInstruction, platform, previous?.goals);
  // Unrecognized page names have no reliable app ID or switch selector.
  // At minimum, require an observed transition for a navigation command.
  const needsTransition = !plan.progress && /^(?:(?:请|帮我|please\b)\s*)*(?:打开|进入|点开|(?:open|go to|enter)\s+).+/i.test(request.trim());
  const searchRequest = previous && plan.completedSearch ? undefined : requestedSearch(searchInstruction);
  const policy = new ConversationPolicy(pinned ? 'Run workflow' : request, plan);
  device = policy.protect(device);
  const workflows = new SkillTurn(skills, policy.protect, previous?.attempted);
  const proof: GoalProof = {};
  let skillEvidence = false;
  const dispatcher = nativeDispatcher(device, identity, platform, signal, bounded, record, goals, swipeRequest, single);
  let searchEvidence: (SearchEvidence & { app: string }) | undefined;
  let searchStart: ReturnType<typeof searchBaseline> | undefined;
  let requestedFinishTool = false;
  const notes = new Set<string>(previous?.notes);
  let visualMiss: { page: string; point: Point; icon?: Point; preview?: Buffer; tryAlternative: boolean } | undefined;
  const tracker = new ConversationProgress();
  let lastHomeApp: string | undefined;
  let blocker: BlockedAction | undefined;
  const missingDispatches = new Map<string, BlockedAction>();
  let labelsBeforeSwipe: Set<string> | undefined;
  let pendingInput: PendingInput | undefined;
  let pendingSearchSubmit: { app: string; query: string } | undefined;
  let pendingLaunch: PendingLaunch | undefined;
  let imageIssue: string | undefined;
  let captureIssue: string | undefined;
  let refreshAfterStaleCapture = false;
  let invalidReplies = 0;
  let replyIssue: string | undefined;
  let lastAction = previous?.lastAction;
  let lastSaved = '';
  let previousMilestones = 0;
  const recordedReadings = new Set<string>();
  const checkKey = (view: View, { selector, node }: ReturnType<ConversationGoals['switchChecks']>[number]) =>
    JSON.stringify([view.app, view.window, selector, node.checked]);
  function checkpoint(inFlight = false) {
    if (!continuation) return;
    const state = {
      request, goals: plan.snapshot(), notes: [...notes].slice(-32),
      attempted: workflows.attemptedIds, lastAction,
      review: inFlight || !!pinned || !!single.start || !!policy.intent.requested.length ||
        !!policy.intent.dispatched || !!pendingInput || !!pendingSearchSubmit ||
        goals.pendingSwitch || !!goals.inputs.pendingCount,
    };
    const key = JSON.stringify(state);
    if (key === lastSaved) return;
    continuation.save(state);
    lastSaved = key;
  }
  if (decide.contextBytes === undefined)
    while (context.length > 1 && Buffer.byteLength(JSON.stringify(context)) > 18000) context.shift();
  let inspectTextInApp = '',
    lastDispatch = '';
  function partial(reason: string, explanation?: string, replyRequested = false) {
    let stop = explanation;
    if (!stop) {
      if (reason === 'TIME_BUDGET') stop = localizedText('timeLimit');
      else if (reason === 'DECISION_BUDGET') stop = localizedText('decisionLimit');
      else if (reason.startsWith('MODEL_')) stop = localizedText('modelNoAction');
      else if (reason === 'VISUAL_TARGET_UNCLEAR') stop = localizedText('unclearTarget');
      else if (reason === 'STALE_OBSERVATION') stop = localizedText('changedScreen');
      else stop = localizedText('stalled');
      const missing = missingDispatches.values().next().value;
      if (missing) stop += localizedText('actionNotDispatched', { action: missing.action });
      else if (blocker) stop += localizedText('lastAction', { action: blocker.action });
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
    if (policy.intent.requested.length)
      return partial('ACTION_NOT_VERIFIED', localizedText('impactMissing'), true);
  }

  function checkPlan(fresh: View, evidence?: Control) {
    const unmet = unmetGoal(fresh, evidence);
    if (unmet) return { unmet };
    const result = plan.verify(fresh, proof);
    if (result.reason) return { unmet: partial(result.reason, result.answer ?? localizedText('goalMissing'), true) };
    return { result };
  }

  async function confirmLaunch(view: View) {
    if (!pendingLaunch || view.app !== pendingLaunch.targetApp) return;
    await record(pendingLaunch.recording);
    progress(localizedText('foregroundVerified', { action: pendingLaunch.description }), 'observed');
    pendingLaunch = undefined;
    blocker = missingDispatches.values().next().value;
    tracker.advanced();
    if (!hasSpace()) throw Error('RECORDING_FULL');
  }

  async function recheck(view: View) {
    let fresh = await observe(device, bounded);
    screenAvailable(fresh);
    if (goals.inputs.hasResult(fresh) && !goals.inputs.hasResult(view)) {
      // The result first appeared while the model was deciding.
      view = fresh;
      fresh = await observe(device, bounded);
      screenAvailable(fresh);
    }
    goals.observeForeground(fresh.app);
    await confirmLaunch(fresh);
    goals.confirmSwitches(fresh);
    goals.inputs.observe(fresh);
    for (const { query, replayable } of goals.inputs.settle(view, fresh)) {
      proof.search = query;
      proof.searchApp = fresh.app;
      if (replayable) {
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
    bounded.throwIfAborted();
    checkpoint();
    await checkDeviceLock(device);
    for (let iteration = 0; iteration < iterationLimit; iteration++) {
      bounded.throwIfAborted();
      if (!hasSpace()) throw Error('RECORDING_FULL');
      activity?.(localizedText(blocker ? 'findingAlternateRoute' : 'observingPhone'));
      let view: View;
      try {
        view = single.readback?.view ?? await readObservation(() => device.snapshot(), bounded, screenTransitionDelays);
      } catch (error) {
        if (swipeRequest && single.start && !single.report && !bounded.aborted &&
          (isTransientObservation(reason(error)) || reason(error) === 'DEVICE_UNAVAILABLE'))
          return { ...unverifiedSwipe(swipeRequest), modelCalls: loop.modelCalls };
        throw error;
      }
      screenAvailable(view);
      if (previous && !iteration) activity?.(localizedText('resumed'));
      goals.observeForeground(view.app);
      // Resolve a fully specified invocation locally. No model fallback on
      // missing permissions, invalid parameters or an unavailable revision.
      if (pinned) {
        const [item, other] = await workflows.choices(request, platform);
        if (!item || other || item.id !== pinned.id || item.version !== pinned.version)
          return partial('SKILL_UNAVAILABLE', localizedText('skillUnavailable'), true);
        const skill = item.id + '@' + item.version;
        const description = localizedText('runSkill', { skill });
        activity?.(description);
        const validate = guardObservation(identity, view, { kind: 'check' }, screenAvailable);
        const receipt = await workflows.run(item, bounded, async () => {
          await checkDeviceLock(device);
          validate(await observe(device, bounded));
        });
        const fresh = await observe(device, bounded);
        screenAvailable(fresh);
        if (policy.unchangedTap(fresh))
          return partial('SKILL_EFFECT_UNVERIFIED', localizedText('skillUnverified'), true);
        progress(description, 'observed');
        const answer = typeof receipt.bluetooth === 'boolean'
          ? localizedText(receipt.bluetooth ? 'bluetoothOn' : 'bluetoothOff')
          : localizedText('skillRan', { skill, steps: String(receipt.steps) });
        return { status: 'succeeded', answer, modelCalls: 0 };
      }
      if (!iteration && quickSearch && !policy.intent.hasForbiddenWrites && searchForm(view)) {
        const description = localizedText('verifySearch', { query: quickSearch.query });
        activity?.(description);
        checkpoint(true);
        const evidence = await executeVerifiedSearch(device, identity, view, quickSearch, bounded);
        if ('reason' in evidence) return partial(evidence.reason, searchFailureMessage(quickSearch, evidence, language));
        await record(recordStep(view, { action: 'verifiedSearch', ...quickSearch }));
        progress(description, 'observed');
        return { status: 'succeeded', answer: searchReport(evidence, language), modelCalls: 0 };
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
      plan.observe(view, proof);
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
          blocker = missingDispatches.values().next().value;
          tracker.advanced();
          if (!hasSpace()) throw Error('RECORDING_FULL');
        } else if (searchField(before) === field && asksToSubmitQuery(searchInstruction, text))
          pendingSearchSubmit = { app: before.app, query: text };
        pendingInput = undefined;
      }
      if (plan.progress?.count && goals.inputs.hasResult(view)) view = await recheck(view);
      const unverifiedInput = goals.inputs.observe(view);
      checkpoint();
      tracker.stage(plan.progress);
      if (tracker.looped(identity, view)) return partial('NAVIGATION_LOOP', localizedText('navigationLoop'), true);
      const milestones = plan.progress;
      if (milestones && milestones.completed.length > previousMilestones) {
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
      const nativeControls = screenControls(view, visualPoint, labelsBeforeSwipe, request);
      const { targets, controls, newLabelRefs, tappable } = nativeControls;
      labelsBeforeSwipe = undefined;
      // Give the new item's native evidence the first look. The model can still request an image.
      if (newLabelRefs.length) inspectTextInApp = '';
      const player = platform === 'android' ? readVideoPlayer(view) : undefined;
      const form = searchRequest && !searchEvidence ? searchForm(view) : undefined;
      const capabilities = deviceCapabilities(device, view);
      if (form && searchRequest?.firstResult && !capabilities.structuredResults)
        return partial('SEARCH_LAYOUT_UNAVAILABLE', localizedText('searchLayoutUnavailable'));
      const inspectScreen = capabilities.screenshot && (!tappable.length || inspectTextInApp === view.app);
      const sendImage = useImages && imageIssue === undefined;
      const useNativeView = captureIssue !== undefined;
      const refreshingCapture = refreshAfterStaleCapture;
      refreshAfterStaleCapture = false;
      let captured;
      try {
        if (inspectScreen && !useNativeView)
          activity?.(localizedText(sendImage ? 'readingScreenshot' : 'recognizingScreenText'));
        captured = await inspectFrame(device, identity, view, bounded, {
          inspectScreen, sendImage, visualPoint, captureIssue, imageIssue, recognizeText,
        });
        captureIssue = undefined;
      } catch (error) {
        bounded.throwIfAborted();
        const code = reason(error);
        if (!isTransientObservation(code)) throw error;
        visualMiss = undefined;
        progress(localizedText('readPhone'), code);
        // Never combine a frame with controls from another window.
        if (code === 'STALE_OBSERVATION' && !refreshingCapture) refreshAfterStaleCapture = true;
        else {
          captureIssue = code;
          blocker = { action: localizedText('readPhone'), outcome: code };
        }
        continue;
      }
      const { frame, modelFrame, textStatus, screenText } = captured;
      const { native, pixels, unchanged } = await tracker.observe(identity, view, captured, preview);
      const icons = frame ? visualIcons(view) : new Map<Control, Point>();
      const centers = [...icons.values()];
      const missedIcon = visualMiss?.icon;
      const sameIcon = missedIcon && centers.some(p => p.x === missedIcon.x && p.y === missedIcon.y);
      // A playing video can change completely behind a stationary toolbar.
      const tryAlternative = visualMiss?.tryAlternative && visualMiss.page === page && frame &&
        (sameIcon || (pixels && !swipePreviewChanged(visualMiss.preview, pixels)));
      const observation = {
        app: view.app,
        taskProgress: plan.progress,
        resumed: previous && { lastAction: previous.lastAction, attemptedSkills: previous.attempted },
        readOnly: policy.intent.readOnly || undefined,
        observeOnly: policy.intent.observeOnly || undefined,
        unconfirmedApp: goals.unconfirmedApp,
        singleSwipe: swipeRequest ? { remaining: single.start ? 0 : 1, readback: single.report?.answer } : undefined,
        verifiedInput,
        unverifiedInput: unverifiedInput || undefined,
        appTitle: view.controls
          .find((n) => n.role === 'XCUIElementTypeApplication')
          ?.labels[0]?.slice(0, 140),
        controls,
        videoPlayer: player ? { title: player.title.slice(0, 140), state: player.state, evidence: player.evidence } : undefined,
        searchTask: searchRequest && { ...searchRequest, actual: form?.field.value, verified: searchEvidence },
        newLabelRefs: newLabelRefs.length ? newLabelRefs : undefined,
        observationId: token,
        textStatus,
        visualIconCenters: centers.length
          ? centers.map(p => ({ x: Number(p.x.toFixed(4)), y: Number(p.y.toFixed(4)) }))
          : undefined,
        screenText: [...screenText].map(([ref, line]) => ({ ref, ...line })),
      };
      const routes = () => availableRoutes(view, nativeControls, captured, centers, !!tryAlternative);
      const { wrappingUp, stopReason } = tracker.plan(
        iteration === iterationLimit - 1, refreshingCapture || useNativeView || !!tryAlternative, routes, blocker?.outcome,
      );
      const decision = {
        wrappingUp, tryAlternative: !!tryAlternative, capabilities, swipeRequest, player: !!player,
        form: !!form, sendImage, inspectScreen, useNativeView, swipeSpent: !!single.start, skillEvidence,
      };
      const offered = policy.filter(conversationTools(token, platform, nativeControls, captured, decision,
        plan.findingTargets(view, targets)),
        view, nativeControls, captured);
      // A workflow cannot replace a single verified gesture, a guarded
      // search submission, or a decision restricted to reporting results.
      const candidates = policy.intent.observeOnly || wrappingUp || swipeRequest || form || pendingSearchSubmit || goals.pendingEvidence
        ? [] : await workflows.choices(request, platform);
      const nextDecision = tracker.repeating
        ? 'Repeated navigation without a verified milestone. Choose another route or ask for help.'
        : decisionHint({ ...decision, unchanged, blocker, visualPoint: !!visualPoint });
      const metadata = {
        dialogue: context,
        platform,
        lastSkill: workflows.last,
        unchangedAfterActions: unchanged || undefined,
        savedNotes: plan.progress?.count ? plan.findings : [...notes],
        lastBlocker: blocker && { action: blocker.action, outcome: blocker.outcome },
        modelReplyHint: replyHint(replyIssue),
        nextDecision: requestedFinishTool
          ? 'Use finish with evidence if all requested steps are verified, or ask_user if more help is needed.'
          : nextDecision,
      };
      activity?.(localizedText(frame ? 'modelObserving' : 'choosingNextStep'));
      let response;
      try {
        response = await loop.nextProjected((history, limit, previous) =>
          conversationContext(observation, metadata, offered, history, limit,
            modelFrame && { ...modelFrame, text: 'Current phone screenshot for ' + token }, candidates, previous));
      } catch (error) {
        bounded.throwIfAborted();
        const code = reason(error);
        if (modelFrame && code === 'CONTEXT_BUDGET') {
          // Reobserve for OCR. Never offer visual tools with a missing image.
          imageIssue = 'The screenshot exceeds the model context window.';
          progress(localizedText('imageTooLarge'), 'observed');
          continue;
        }
        if (
          [
            'MODEL_INVALID_JSON',
            'MODEL_REPLY_TRUNCATED',
            'MODEL_TOOL_CALL_REQUIRED',
            'MODEL_INVALID_TOOL_CALL',
          ].includes(code)
        ) {
          progress(localizedText('readingModelReply'), code);
          invalidReplies++;
          replyIssue = code;
          if (invalidReplies >= 3 || iteration === iterationLimit - 1) return partial(code);
          continue;
        }
        if (!frame || !['MODEL_HTTP_400', 'MODEL_HTTP_415', 'MODEL_HTTP_422'].includes(code))
          throw error;
        imageIssue = 'The endpoint rejected image input.';
        progress(localizedText('imageRejected'), 'observed');
        continue;
      }
      invalidReplies = 0;
      replyIssue = undefined;
      bounded.throwIfAborted();
      const { prompt, decision: choice } = response;
      const { reply, name } = choice;
      const ending = !reply.tool_calls.length ||
        (reply.tool_calls.length === 1 && ['finish', 'finish_visual'].includes(name));
      const a = choice.args;
      // Share the normal finish read with any outstanding checks. Before
      // navigating away, retain proof of a completed intermediate result.
      const mayLeave = !choice.rejected && !['wait', 'ask_user', 'report_partial', 'inspect_screen', 'read_screen_text', 'save_finding'].includes(name);
      const launchTarget = goals.unconfirmedApp;
      const cited = targets.get(a.evidence);
      const awaitingSwitch = cited && goals.waitingForSwitch(view, cited.node);
      const beforeLeaving = mayLeave && !ending && plan.switchChecks(view).some(c => !recordedReadings.has(checkKey(view, c)));
      const finishView = (ending && goals.pendingEvidence) ||
        beforeLeaving || (mayLeave && (goals.pendingSwitch || goals.inputs.hasResult(view))) ||
        (ending && reply.tool_calls.length && (searchRequest || pendingSearchSubmit || plan.progress || skillEvidence))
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
      if (!reply.tool_calls.length) {
        if (searchRequest && !searchEvidence) return incompleteSearch(view, searchRequest);
        const unmet = unmetGoal(finishView ?? view);
        if (unmet) return unmet;
        if ((searchEvidence || finishView) && !requestedFinishTool) {
          requestedFinishTool = true;
          choice.commit({ outcome: 'FINISH_EVIDENCE_REQUIRED' });
          continue;
        }
        return { status: 'needs_review', modelCalls: loop.modelCalls, answer: searchEvidence
          ? localizedText('remainingUnconfirmed', { answer: searchReport(searchEvidence, language) }) : reply.content };
      }
      requestedFinishTool = false;
      let outcome = choice.rejected;
      if (name === 'swipe' && swipeRequest && single.start && outcome === 'TOOL_UNAVAILABLE')
        outcome = 'SWIPE_LIMIT_REACHED';
      let description = name, dispatchKey = 'action';
      let verifiedPause: { tapped: boolean; evidence: string } | undefined;
      let receipt: SkillReceipt | undefined;
      let attemptedInput: InputTarget | undefined;
      let verifiedGoals: ReturnType<ConversationGoals['verify']> | undefined;
      if (tryAlternative && visualMiss) visualMiss.tryAlternative = false;
      // The two enums alone would allow the version of a different skill.
      // Authorize the exact pair in this turn's final (possibly trimmed) offer.
      const skill = name === 'run_skill' && !outcome
        ? prompt.skills.find(item => item.id === a.skillId && item.version === a.skillVersion) : undefined;
      if (!outcome && name === 'run_skill' && !skill) outcome = 'INVALID_ARGUMENTS';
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
        if (name === 'finish' && useNativeView && target) {
          // A failed visual route can be superseded by a newly exposed native result.
          const previous = missingDispatches.get('action')?.previousVisualTargets;
          if (previous && !previous.has(JSON.stringify(target.selector))) missingDispatches.delete('action');
        }
        const missing = missingDispatches.values().next().value;
        if ((name === 'finish' || name === 'finish_visual') && missing)
          return partial(missing.outcome);
        if (name === 'input_text' && target) {
          attemptedInput = { app: view.app, selector: target.selector, text: a.text };
          dispatchKey = JSON.stringify(['input', view.app, target.selector, a.text]);
        }
        if (name === 'verified_search' && form && searchRequest)
          dispatchKey = JSON.stringify(['input', view.app, form.input, searchRequest.query]);
        const requestedPoint = { x: a.x, y: a.y };
        const hit = name === 'tap_visual' ? topControlAt(view, requestedPoint) : undefined;
        const icon = hit && icons.get(hit);
        const visualTarget = icon ?? requestedPoint;
        const queryEdit = goals.inputs.pendingSearch;
        const pending = pendingSearchSubmit ?? (queryEdit && { app: queryEdit.before.app, query: queryEdit.text });
        let queryView: View | undefined;
        let queryButton: Control | undefined;
        let checkTarget = screenAvailable;
        if (pending) {
          const field = view.app === pending.app && searchField(view);
          const buttons = field && submitButtons(view, field);
          const submit = buttons && buttons.length === 1 && buttons[0];
          const point = name === 'tap_visual' ? visualTarget : name === 'tap' ? visual : undefined;
          if (submit && ((name === 'tap' && target?.node === submit) ||
            (point && containsPoint(submit.bounds, pointInView(view, point))))) {
            if (queryEdit?.submitted) return unmetGoal(view)!;
            // Other controls, including matching suggestions, can still repair the query.
            checkTarget = fresh => {
              screenAvailable(fresh);
              queryView = fresh.app === pending.app ? fresh : undefined;
              const input = queryView && searchField(queryView);
              const buttons = input && submitButtons(fresh, input);
              if (!input || buttons?.length !== 1 ||
                  (input.value !== pending.query && (pendingSearchSubmit || input.value !== undefined)))
                throw Error('SEARCH_NOT_SUBMITTED');
              queryButton = buttons[0];
            };
          }
        }
        const deferVisualSubmit = () => queryView && queryButton && goals.inputs.selected(queryView, queryButton);
        const citesReceipt = name === 'finish' && (a.evidence === 'lastSkill' || a.evidence === 'foreground');
        if (citesReceipt && asksBluetoothState(request) &&
          !(skillEvidence && typeof workflows.last?.bluetooth === 'boolean'))
          return partial('BLUETOOTH_STATE_UNVERIFIED', localizedText('bluetoothUnknown'));
        if (ending) {
          const fresh = finishView ?? view;
          const hits = target && matchingControls(fresh, target.selector);
          const checked = checkPlan(fresh, hits?.length === 1 ? hits[0] : undefined);
          if (checked.unmet) return checked.unmet;
          verifiedGoals = checked.result;
          if (verifiedGoals?.answer) a.message = verifiedGoals.answer;
          if (skillEvidence && policy.unchangedTap(fresh) && !verifiedGoals?.checks.length)
            return partial('SKILL_EFFECT_UNVERIFIED', localizedText('skillUnverified'), true);
          if (needsTransition && tracker.stillAtStart && !proof.launch && !previous)
            return partial('TASK_INCOMPLETE', localizedText('goalMissing'), true);
        }
        const skillLabel = skill?.id.startsWith('script:') ? skill.title.slice(0, 80) :
          skill ? skill.id + '@' + skill.version : '';
        if (skill) description = localizedText('runSkill', { skill: skillLabel });
        else if (name === 'inspect_screen') description = localizedText('inspect');
        else if (name === 'save_finding') description = localizedText('savingFinding');
        else if (name === 'pause_video_center') description = localizedText('pauseVideoCenter');
        else if (name === 'verified_search' && searchRequest)
          description = localizedText('verifySearch', { query: searchRequest.query });
        else if (name === 'tap_visual')
          description = localizedText('tapVisual', { label: a.label.trim().slice(0, 48) });
        else if (name === 'finish_visual') description = localizedText('verifyScreen');
        else if (name === 'read_screen_text') description = localizedText('readScreenText');
        else if (name === 'tap' && visual)
          description = localizedText('tapScreenText', { label: visual.text.slice(0, 48) });
        else if (name === 'input_text') description = localizedText('inputText', { text: a.text.slice(0, 64) });
        else if (target && (name === 'tap' || name === 'back'))
          description = localizedText(name, { label: (target.node.labels[0] || target.node.id).slice(0, 48) });
        else if (name === 'launch_app') description = localizedText('launch', { app: a.app });
        else if (name === 'open_app_by_name') description = localizedText('launch', { app: a.name });
        else if (name === 'home') description = localizedText('home');
        else if (name === 'dismiss_keyboard') description = localizedText('dismissKeyboard');
        else if (name === 'swipe') description = localizedText(swipeDescriptions[a.direction]);
        else if (name === 'finish') description = localizedText('finish');
        else if (name === 'ask_user') description = localizedText('ask');
        else if (name === 'report_partial') description = localizedText('summarize');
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
        if (mayLeave && !ending) checkpoint(true);
        try {
          if (skill) {
            const verifyView = guardObservation(identity, view, { kind: 'check' }, screenAvailable);
            try {
              receipt = await workflows.run(skill, bounded, async () => {
                await checkDeviceLock(device);
                verifyView(await observe(device, bounded));
              });
            } catch (error) {
              // Several actions can already have reached the phone. Never
              // fall through to the ordinary single-action retry loop.
              const code = reason(error);
              if (bounded.aborted || ['ACTION_OUTCOME_UNKNOWN', 'ACTION_NOT_AUTHORIZED', 'ACTION_REVIEW_REQUIRED', 'UNAUTHORIZED', 'FORBIDDEN',
                'DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN'].includes(code))
                throw error;
              progress(description, code);
              return partial(code, localizedText('skillStopped', { skill: skillLabel, code }), true);
            }
            outcome = 'dispatched';
            lastDispatch = JSON.stringify(['run_skill', skill.id, skill.version]);
            inspectTextInApp = '';
          } else if (name === 'save_finding' && target) {
            const fresh = await observe(device, bounded);
            screenAvailable(fresh);
            const saved = plan.saveFinding(view, target.node, fresh);
            outcome = saved.outcome;
            for (const check of saved.checks) {
              if (!hasSpace()) throw Error('RECORDING_FULL');
              await record(recordStep(fresh, { action: 'check', ...check.selector }, check.node));
            }
            if (saved.finding) {
              tracker.advanced();
              const count = plan.progress!.count!;
              description = localizedText('savedFinding', { done: String(count.collected), total: String(count.required) });
            }
          } else if (name === 'report_partial') {
            progress(description, 'observed');
            return partial(stopReason, a.message.trim());
          } else if (name === 'read_screen_text' || name === 'inspect_screen') {
            inspectTextInApp = view.app;
            outcome = 'observed';
          } else if (name === 'verified_search' && form && searchRequest) {
            searchStart = searchBaseline(view, form.field);
            const evidence = await executeVerifiedSearch(device, identity, view, searchRequest, bounded);
            if ('reason' in evidence) {
              progress(description, evidence.reason);
              return { status: 'needs_review', reason: evidence.reason, answer: searchFailureMessage(searchRequest, evidence, language), modelCalls: loop.modelCalls };
            }
            confirmInput(view, form.input, evidence.query);
            searchEvidence = { ...evidence, app: view.app };
            proof.search = evidence.query;
            proof.searchApp = view.app;
            if (pendingSearchSubmit?.app === view.app && pendingSearchSubmit.query === evidence.query) pendingSearchSubmit = undefined;
            await record(recordStep(view, { action: 'verifiedSearch', ...searchRequest }));
            lastDispatch = JSON.stringify([view.app, 'verifiedSearch', evidence.query]);
            outcome = 'dispatched';
            if (a.next === 'report' && (!swipeRequest || single.report) && !plan.progress?.count) {
              progress(description, outcome);
              missingDispatches.delete('action');
              missingDispatches.delete(dispatchKey);
              const missed = missingDispatches.values().next().value;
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
          } else if (frame && (name === 'tap_visual' || name === 'finish_visual')) {
            const tap = name === 'tap_visual';
            const label = (tap ? a.label : a.message).trim();
            if (!label) throw Error('INVALID_ARGUMENTS');
            const anchor = await imageTarget(frame, visualTarget);
            const signature = JSON.stringify([view.app, view.window, anchor]);
            if (tap && signature === lastDispatch) outcome = 'NO_PROGRESS';
            else {
              const fresh = finishView ?? await observe(device, bounded);
              const scope = icon ? { kind: 'visualTap' as const, point: icon } : { kind: 'check' as const };
              guardObservation(identity, view, scope, checkTarget)(fresh);
              const livePoint = tap ? { ...visualTarget, bounds: icon ? hit?.bounds : undefined } : undefined;
              await policy.visual(label, false, () =>
                executeImageTarget(device, identity, fresh, anchor, tap, bounded, livePoint));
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
              inspectTextInApp = view.app;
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
              await policy.visual(visual.text, true, () =>
                executeTextTarget(device, identity, fresh, visual.text, 'tap', bounded, recognizeText));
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
              await record(recordStep(fresh, { action: 'pause' }));
              outcome = 'dispatched';
            } else if (!a.message.trim()) outcome = 'EMPTY_MESSAGE';
            else {
              if (name === 'finish') {
                // Older clients used foreground after a workflow. In either
                // case a verified switch reading takes precedence over prose.
                if (skillEvidence && citesReceipt && typeof workflows.last?.bluetooth === 'boolean')
                  a.message = localizedText(workflows.last.bluetooth ? 'bluetoothOn' : 'bluetoothOff');
                if (visual)
                  await executeTextTarget(device, identity, fresh, visual.text, 'check', bounded, recognizeText);
                const command = visual
                  ? { action: 'checkScreenText', text: visual.text }
                  : { action: 'check', ...target?.selector };
                // A foreground receipt alone would discard the measured value on replay.
                const checks = verifiedGoals?.checks ?? [];
                for (const check of checks)
                  await record(recordStep(fresh, { action: 'check', ...check.selector }, check.node));
                if (visual || (target ? !checks.some(c => matchingControls(fresh, target.selector).includes(c.node))
                  : !checks.length && fresh.app !== lastHomeApp)) await record(recordStep(fresh, command, target?.node));
                progress(description, 'observed');
              }
              return {
                status: name === 'finish' ? 'succeeded' : 'needs_review',
                replyRequested: name === 'ask_user',
                answer: a.message.trim(),
                modelCalls: loop.modelCalls,
              };
            }
          } else {
            const result = await dispatcher.dispatch(name, a, description, view, {
              target, captured, native, page, pixels, checkTarget, lastDispatch,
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
              proof.home = lastHomeApp;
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
          if (code === 'ACTION_OUTCOME_UNKNOWN' && name === 'swipe' && single.start && !single.report) {
            progress(description, code);
            let current;
            try { current = visibleSwipeItem(await observe(device, bounded), single.start); }
            catch { signal.throwIfAborted(); }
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
          if (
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
      choice.commit({ outcome: outcome!, verifiedPause, skill: receipt });
      if (outcome === 'SWIPE_LIMIT_REACHED') {
        if (wrappingUp || tracker.stalled())
          return partial(outcome, localizedText('followUpUnconfirmed', { answer: single.report?.answer ?? '' }).trim());
        continue;
      }
      if (single.report && outcome === 'dispatched' && name !== 'wait' && name !== 'swipe') single.followed = true;
      if (attemptedInput && (outcome === 'dispatched' || outcome === 'observed')) {
        confirmInput(view, attemptedInput.selector, attemptedInput.text);
        if (outcome === 'observed') blocker = missingDispatches.values().next().value;
      }
      if (wrappingUp) return partial(stopReason);
      if (outcome === 'dispatched' && name !== 'wait') {
        // A later phone action can invalidate a workflow's final state.
        // Keep the receipt as history, but withdraw it as current evidence.
        skillEvidence = !!receipt;
        proof.bluetooth = receipt?.bluetooth;
        if (name !== 'home') lastHomeApp = undefined;
        // A navigation action can prepare a retry. Only the matching gesture clears a missed swipe.
        missingDispatches.delete('action');
        missingDispatches.delete(dispatchKey);
        blocker = missingDispatches.values().next().value;
        visualMiss = undefined;
      } else if (outcome !== 'observed' && outcome !== 'dispatched') {
        blocker = { action: description, outcome: outcome! };
        if (outcome === 'INPUT_TARGET_CHANGED') blocker.replacedField = attemptedInput;
        if (name === 'tap_visual' && outcome === 'VISUAL_TARGET_UNCLEAR')
          blocker.previousVisualTargets = new Set([...targets.values()].map(t => JSON.stringify(t.selector)));
        if (!['INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED', 'SWITCH_STATE_UNVERIFIED', 'APP_NOT_FOREGROUND', 'APP_LAUNCH_ALREADY_ATTEMPTED'].includes(outcome!) &&
          ((name === 'run_skill' && !workflows.last) ||
            ['swipe', 'tap', 'tap_visual', 'input_text', 'back', 'launch_app', 'open_app_by_name', 'home', 'dismiss_keyboard'].includes(name)))
          missingDispatches.set(dispatchKey, blocker);
        // The cited result became stale during the decision. Read the new
        // page's controls first without replaying the navigation or forcing OCR.
        if (name === 'finish' && outcome === 'STALE_OBSERVATION') inspectTextInApp = '';
        else if (
          name !== 'input_text' && (name !== 'swipe' || sendImage || !tappable.length) &&
          (outcome === 'NO_PROGRESS' || isTargetUnavailable(outcome!) || isTransientObservation(outcome!))
        )
          inspectTextInApp = view.app;
      }
      if (outcome === 'dispatched' && ['tap', 'back', 'tap_visual', 'home', 'launch_app', 'open_app_by_name', 'swipe'].includes(name)) {
        const destination = targets.get(a.target)?.selector ?? screenText.get(a.target)?.text ??
          (name === 'tap_visual' ? [a.x, a.y] : a.app ?? a.name ?? a.direction);
        tracker.moved(name, destination);
      }
      tracker.afterDecision(name, outcome!, !!blocker, routes);
    }
    return partial('DECISION_BUDGET');
  } catch (e) {
    const code =
      reason(e) === 'ACTION_OUTCOME_UNKNOWN'
        ? reason(e)
        : signal.aborted
          ? 'CANCELLED'
          : bounded.aborted
            ? 'TIME_BUDGET'
            : reason(e);
    if (code === 'TIME_BUDGET') return partial(code);
    if (code === 'INVALID_SKILL_ARGUMENTS') return partial(code, localizedText('skillArguments'), true);
    if (code === 'ACTION_NOT_AUTHORIZED') return partial(code, localizedText('notAuthorized'), true);
    if (code === 'ACTION_REVIEW_REQUIRED') return partial(code, localizedText('impactReview'), true);
    if (code === 'DEVICE_LOCKED' || code === 'DEVICE_AUTH_REQUIRED') return partial(code, localizedText('locked'), true);
    if (code === 'KEYBOARD_UNAVAILABLE' || code === 'KEYBOARD_DISMISS_UNVERIFIED')
      return partial(code, localizedText('checkKeyboard'), true);
    if (isTransientObservation(code))
      return partial(code, localizedText('unstableScreen'), true);
    return {
      status: code === 'SENSITIVE_OR_BLOCKED_SCREEN' ? 'needs_review' : 'failed',
      reason: code,
      modelCalls: loop.modelCalls,
    };
  }
}
