import { conversationLanguage, conversationText } from '../../ai/conversation/i18n.js';
import { conversationTimeLimitMs, runConversation, type ConversationResult } from '../../ai/conversation/conversation.js';
import { extractChatTask } from '../../ai/conversation/task-plan.js';
import { continuing, type Checkpoint } from '../../ai/conversation/continuation.js';
import { chatClient, chatRequestTimeout } from '../../ai/models/chat.js';
import { maxDemonstrationSteps, recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { describeTap, resolveLaunch } from '../../automation/recording/manual.js';
import { executeRound, type Progress } from '../../automation/runner.js';
import { compileStep } from '../../execution/steps.js';
import { isRetiredInvocation, localOperation } from '../../ai/conversation/local.js';
import { object } from '../../shared/validation.js';
import type { parseTask } from '../../automation/tasks/task.js';
import { executeStep } from '../../execution/executor.js';
import { recordingList } from '../../execution/list-actions.js';
import { ActionIntent } from '../../execution/intent.js';
import { reason } from '../../execution/observation.js';
import {
  anonymousInput, guardObservation, matchingControls, resolveControl, screenAvailable, uniqueSelector, type View,
} from '../../execution/step-model.js';
import {
  commentCloseState, commentCloseTarget, CommentCloseUnverified, type CommentCloseProof, type CommentVideo,
} from '../../features/video/comment-panel.js';
import { deviceSkills } from '../../skills/registry.js';
import { activeTaskDevice } from '../../skills/readiness.js';
import type { ArtifactStore } from '../../storage/artifact-store.js';
import type { RunResult as Result } from '../../storage/run-store.js';
import type { ServiceDevice } from '../devices/drivers.js';
import { checkLiveGeometry } from '../devices/live-controls.js';
import type { RunCaptures } from './capture.js';
import { json, type LiveRun, type ModelProfile, type RunResources, type ServicePrincipal } from './contracts.js';
import { failed, type RunResults } from './results.js';
import { requireProfile, resolveChatGuide } from './submission.js';

// Keep the driver as the receiver. Both Settings navigation and foreground
// commands use this run's existing session, transport lock and dispatch guard.
export function previewDevice(device: ServiceDevice, check: () => void, preview?: () => Promise<unknown>): ServiceDevice {
  const watch = <A extends unknown[], R>(operation: (...args: A) => Promise<R>) => async (...args: A) => {
    check();
    const result = await operation(...args);
    await preview?.();
    return result;
  };
  return {
    screen: device.screen,
    focusedInput: device.focusedInput && {
      locate: device.focusedInput.locate?.bind(device.focusedInput),
      read: device.focusedInput.read.bind(device.focusedInput),
      insert: watch(device.focusedInput.insert.bind(device.focusedInput)),
    },
    dismissKeyboard: device.dismissKeyboard && watch(device.dismissKeyboard.bind(device)),
    listApps: device.listApps?.bind(device),
    isLocked: device.isLocked?.bind(device),
    snapshot: device.snapshot.bind(device), screenshot: device.screenshot.bind(device),
    foregroundApp: device.foregroundApp.bind(device), observe: device.observe.bind(device),
    close: device.close.bind(device), launch: watch(device.launch.bind(device)),
    perform: watch(device.perform.bind(device)), back: watch(device.back.bind(device)),
    goHome: device.goHome && watch(device.goHome.bind(device)),
    move: watch(device.move.bind(device)),
  };
}

function roundReport(value: Awaited<ReturnType<typeof executeRound>>) {
  const { status, reason, evidence } = value;
  return { status, reason, evidence };
}

// Execute only on an already claimed session. Keep the live guard in all
// model, preview and repeat paths, including reads after a device action.
export class RunExecution {
  constructor(
    private readonly profiles: readonly ModelProfile[],
    private readonly resources: RunResources,
    private readonly captures: RunCaptures,
    private readonly artifacts: ArtifactStore,
    private readonly results: RunResults,
  ) {}

  async execute(
    run: LiveRun, check: () => void,
    task?: Awaited<ReturnType<typeof parseTask>>,
  ): Promise<Result> {
    const { row, request, job, platform, signal } = run;
    let { device } = run;
    if (request.kind === 'capture') return this.captures.capture(run);
    const profile = job.modelProfile ? requireProfile(this.profiles, job.modelProfile) : undefined;
    const requestTimeoutMs = chatRequestTimeout(!!profile?.config.contextTokens);
    const model = profile && chatClient(request.kind === 'chat'
      ? { ...profile.config, requestTimeoutMs, maxRetries: 5 } : profile.config,
      fetch, undefined, signal, request.kind === 'chat');
    // Resolve a lock reply before preparation so a resumed passive task cannot wake the device.
    const chatLink = request.kind === 'chat' ? job.conversation : undefined;
    const dialogue = chatLink?.dialogue ?? (chatLink && this.resources.conversationDialogue?.(
      json<ServicePrincipal>(row.principal), chatLink.id, chatLink.turn, model?.contextBytes,
    )) ?? [];
    const message = String(request.input.message ?? '');
    const previous = chatLink && continuing(message, dialogue.at(-1)?.reason)
      ? this.resources.previousCheckpoint?.(json<ServicePrincipal>(row.principal), chatLink.id, chatLink.turn)
      : undefined;
    // The reply may only acknowledge unlocking. Apply preparation and
    // preview rules to the same original command that chat will resume.
    const command = previous?.request ?? message;
    if (chatLink && isRetiredInvocation(command)) throw Error('UNSUPPORTED_COMMAND');
    const direct = chatLink && !previous?.collection ? localOperation(command) : undefined;
    // Discover only from this turn's user message. Do not carry a previous
    // guide or its body across continuation checkpoints.
    const guide = chatLink && (request.input.guideRef !== undefined || (!previous && model))
      ? resolveChatGuide(this.resources, json<ServicePrincipal>(row.principal), platform, previous?.request ?? message,
          request.input.guideRef, direct) : undefined;
    const guideRef = guide && { id: guide.id, version: guide.version };
    const popup = direct?.kind === 'handoffText' ? undefined : direct?.kind;
    // The source value is transient. Do not persist it as a preview image.
    const handoff = direct?.kind === 'handoffText';
    // A locked screen can interrupt a continuation before the first observation.
    // Keep the original request and its authorization across that pause too.
    if (previous) this.resources.checkpoint?.(job.conversation!.id, row.id, previous);
    const prepareOnly = request.kind === 'step' && object(request.input.step) &&
      request.input.step.action === 'ensureDeviceReady';
    // Only explicit preparation and new tasks may change screen state. A
    // gesture tied to an observation must never be redirected after unlocking.
    // Preparation can wake or swipe the phone. A request for observation
    // alone must reach the lock check without these side effects.
    const passive = request.kind === 'chat' && (previous?.review ||
      (!previous?.collection && new ActionIntent(previous?.request ?? message).observeOnly));
    let prepared: { view: View; at: number } | undefined;
    if (prepareOnly || (request.kind !== 'step' && device.screen && !passive)) {
      try {
        const view = await deviceSkills(device).ensureDeviceReady(signal, popup);
        if (view.visualFallback && request.kind === 'chat') prepared = { view, at: performance.now() };
        check();
      } catch (error) {
        const code = reason(error);
        if (signal.aborted || !['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN'].includes(code))
          throw error;
        const frame = request.preview && !handoff && (prepareOnly || request.kind === 'chat')
          ? await this.captures.frameResult(run) : {};
        const language = conversationLanguage([{ user: previous?.request ?? message }]);
        return { status: 'needs_review', reason: code, result: prepareOnly
          ? { kind: 'step', action: 'ensureDeviceReady', ...frame }
          : request.kind === 'chat'
            ? { kind: 'chat', conversationId: job.conversation!.id, turn: job.conversation!.turn,
                answer: conversationText(language, code === 'SENSITIVE_OR_BLOCKED_SCREEN' ? 'blockedScreen' : 'locked'),
                replyRequested: true, modelCalls: 0, confirmedStepCount: 0, ...frame }
            : { kind: request.kind, rounds: [] } };
      }
      if (prepareOnly) return {
        status: 'succeeded', result: { kind: 'step', action: 'ensureDeviceReady',
          ...(request.preview ? await this.captures.frameResult(run) : {}) },
      };
    }
    if (request.kind === 'step') return this.step(run);

    const progress: Progress = ({ name, status, phase }) => {
      this.results.event(row.id, 'run.progress', { name, status, phase });
    };
    let lastFrame = 0;
    const preview = request.preview && !handoff ? async (captured?: Buffer) => {
      if (signal.aborted) return;
      if (Date.now() - lastFrame < 500) return captured;
      lastFrame = Date.now();
      try {
        check();
        const image = captured ?? await device.screenshot();
        await this.artifacts.save(row.id, 'screenshot', 'image/png', image);
        return image;
      } catch (error) {
        progress({ kind: 'evidence', name: 'preview', status: reason(error) });
      }
    } : undefined;
    const input = request.input;
    let lastView: View | undefined;
    const decide: typeof model = model && ((...args) => {
      lastView = undefined;
      check();
      // A guide may be changed, deleted or revoked while observing a phone.
      if (guideRef) resolveChatGuide(this.resources, json<ServicePrincipal>(row.principal), platform, message, guideRef);
      return model(...args);
    });
    if (decide) decide.contextBytes = model?.contextBytes;
    if (request.kind === 'chat') {
      const conversation = job.conversation!;
      let confirmed = 0;
      const capture = input.record !== false;
      const remaining = () => (conversation.remainingSteps ?? maxDemonstrationSteps) - confirmed;
      let lastViewAt = 0;
      const watched = preview ? {
        screen: device.screen,
        focusedInput: device.focusedInput && {
          locate: device.focusedInput.locate?.bind(device.focusedInput),
          read: device.focusedInput.read.bind(device.focusedInput),
          insert: (...args: Parameters<typeof device.focusedInput.insert>) => {
            lastView = undefined;
            check();
            return device.focusedInput!.insert(...args);
          },
        },
        dismissKeyboard: device.dismissKeyboard && ((signal?: AbortSignal) => {
          lastView = undefined;
          return device.dismissKeyboard!(signal);
        }),
        isLocked: device.isLocked?.bind(device),
        listApps: device.listApps?.bind(device),
        snapshot: async () => {
          lastView = undefined;
          lastView = await device.snapshot();
          lastViewAt = performance.now();
          return lastView;
        },
        screenshot: device.screenshot.bind(device), foregroundApp: device.foregroundApp.bind(device),
        perform: (...args: Parameters<ServiceDevice['perform']>) => { lastView = undefined; return device.perform(...args); },
        launch: (...args: Parameters<ServiceDevice['launch']>) => { lastView = undefined; return device.launch(...args); },
        back: () => { lastView = undefined; return device.back(); },
        goHome: device.goHome && ((signal?: AbortSignal) => { lastView = undefined; return device.goHome!(signal); }),
      } : device;
      const activity = (message: string) => this.results.event(row.id, 'run.progress', { name: 'activity', message });
      const language = conversationLanguage([{ user: previous?.request ?? message }]);
      const deadline = Math.min(Date.now() + conversationTimeLimitMs, row.deadlineAt ? Date.parse(row.deadlineAt) : Infinity);
      const resume = { safe: false };
      const save = (state: Checkpoint) => {
        resume.safe = false;
        if (!this.resources.checkpoint) return;
        this.resources.checkpoint(conversation.id, row.id, state);
        resume.safe = !state.review && !direct && !new ActionIntent(state.request).requested.length;
      };
      const task = await extractChatTask(message, previous, direct ? undefined : decide, deadline, check, () => {
        // Planning can time out before the first device observation. Save
        // only the user's request until the host has verified a plan.
        if (!previous) save({ request: message });
        activity(conversationText(language, 'planningTask'));
      }, signal);
      const chat: ConversationResult = task.reason ? {
        status: task.reason === 'TIME_BUDGET' ? 'needs_review' : 'failed',
        reason: task.reason, modelCalls: 0,
        ...(task.reason === 'TIME_BUDGET' && { answer: conversationText(language, 'timeLimit') }),
      } : await runConversation(
        watched, platform + ':' + row.deviceId, platform, [...dialogue, { user: message, collection: task.collection }],
        decide ?? (async () => { throw Error('MODEL_PROFILE_UNAVAILABLE'); }), signal,
        async (step) => {
          if (!capture) return;
          this.results.confirm(row, job, step);
          confirmed++;
        },
        (name, status) => progress({ kind: 'action', name, status }),
        () => !capture || remaining() > 0,
        activity,
        input.useImages === true,
        preview,
        undefined,
        { guidance: guide, initialView: prepared && performance.now() - prepared.at < 500 ? prepared.view : undefined },
        {
          previous, save,
          navigationAnchors: app => this.resources.navigationAnchors?.(
            json<ServicePrincipal>(row.principal), conversation.id, app) ?? [],
        },
        deadline,
      );
      // Only reuse an immediately preceding read as the pre-screenshot sample.
      // captureView still takes a new PNG and validates it against a second read.
      const initialView = chat.reason !== 'TIME_BUDGET' && (chat.status === 'succeeded' || chat.status === 'needs_review') &&
        performance.now() - lastViewAt < 500 ? lastView : undefined;
      if (initialView && !signal.aborted) check();
      return {
        status: chat.status === 'succeeded' ? 'succeeded' : chat.status === 'needs_review' ? 'needs_review' : 'failed',
        reason: chat.reason,
        result: {
          kind: 'chat', conversationId: conversation.id, turn: conversation.turn,
          answer: chat.answer, replyRequested: chat.replyRequested === true,
          ...(resume.safe && chat.status === 'needs_review' && chat.reason === 'TIME_BUDGET' && !chat.replyRequested &&
            (!signal.aborted || reason(signal.reason) === 'RUN_TIMEOUT') && { autoContinuable: true }),
          modelCalls: task.modelCalls + chat.modelCalls, confirmedStepCount: confirmed,
          ...(guide && chat.modelCalls > 0 && { guideRef: { ...guideRef, name: guide.name } }),
          ...(chat.items && { items: chat.items }),
          ...(chat.partialItems && { partialItems: chat.partialItems }),
          ...(preview && !signal.aborted && chat.reason !== 'TIME_BUDGET'
            ? await this.captures.frameResult(run, initialView) : {}),
        },
      };
    }

    const rounds: ReturnType<typeof roundReport>[] = [];
    const repeat = Number(input.repeat ?? 1);
    if (preview) device = previewDevice(device, check, preview);
    device = activeTaskDevice(device, platform, signal);
    for (let index = 0; index < repeat; index++) {
      check();
      const result = roundReport(await executeRound(
        device, platform + ':' + row.deviceId, { task, decide, vision: input.useImages === true }, signal, progress,
      ));
      rounds.push(result);
      if (result.status !== 'succeeded')
        return { status: result.status === 'needs_review' ? 'needs_review' : 'failed',
          reason: result.reason, result: { kind: request.kind, rounds } };
    }
    return { status: 'succeeded', result: { kind: request.kind, rounds } };
  }

  private async step(run: LiveRun): Promise<Result> {
    const { row, request, job, platform, device, signal } = run;
    const input = request.input;
    const { step } = await compileStep(input.step, platform);
    const identity = platform + ':' + row.deviceId;
    const raw = input.step as Record<string, unknown> & { action: string };
    let guard: ((view: View) => void) | undefined;
    if (typeof input.observationId === 'string') {
      const id = input.observationId;
      const observed = this.captures.requireForStep(id, row.deviceId, step);
      const reference = json<View & { commentOrigin?: CommentVideo; blockedReason?: string }>(observed.view);
      if (platform === 'android' && !device.commentOrigin) device.commentOrigin = reference.commentOrigin;
      const validate = guardObservation(identity, reference, step, screenAvailable);
      const closeAt = (view: View) => step.kind === 'tap' && commentCloseTarget(view, step,
        'selector' in step ? matchingControls(view, step.selector)[0] : undefined);
      const expectedClose = platform === 'android' && closeAt(reference);
      guard = (view) => {
        this.captures.requireForStep(id, row.deviceId, step);
        // A sleeping phone can expose exactly the same app tree after wake.
        // A read-only frame can never become permission for a later gesture.
        if (reference.blockedReason) throw Error('STALE_OBSERVATION');
        if (step.kind === 'tap' || 'point' in step || 'from' in step || step.kind === 'editMenu' ||
            (step.kind === 'back' && !step.selector))
          validate(json<View>(observed.before));
        validate(view);
        if (expectedClose && !closeAt(view)) throw Error('STALE_OBSERVATION');
      };
    }
    let recorded: RecordedStep | undefined;
    let visualFallback = false;
    const manual = input.recordSkill === true;
    let skillList: string | undefined;
    const capture = (view: View) => {
      screenAvailable(view);
      guard?.(view);
      visualFallback = !!view.visualFallback;
      if (manual && (step.kind === 'swipe' || step.kind === 'tap')) skillList = recordingList(view, step);
      if ((!job.conversation && !manual) || step.kind === 'waitFor' || (manual && recorded)) return;
      const node = 'selector' in step && step.selector ? resolveControl(view, step.selector, step.kind === 'input') : undefined;
      const selector = node && raw.id === undefined && raw.label === undefined
        ? uniqueSelector(view, node, step.kind !== 'input') ??
          (step.kind === 'input' ? anonymousInput(view, node) : undefined) : undefined;
      if (node && raw.id === undefined && raw.label === undefined && !selector) throw Error('RECORDING_TARGET_UNAVAILABLE');
      recorded = recordStep(view, { ...raw, ...selector }, node);
    };
    const started = performance.now();
    let frame: { frame?: Record<string, unknown>; captureError?: string } | undefined;
    try {
      let proof: CommentCloseProof | undefined;
      const point = manual && step.kind === 'tap' && 'point' in step ? step.point : undefined;
      if (input.livePreview !== undefined || point) {
        // A video frame has no control tree. Sample the current target under
        // the device lock and verify it again at dispatch. Only a manual
        // point without a native target needs visual matching.
        if (input.livePreview !== undefined) device.deferHierarchyRetry?.();
        const reference = await device.snapshot();
        signal.throwIfAborted();
        if (input.livePreview !== undefined) checkLiveGeometry(input.livePreview, reference);
        screenAvailable(reference);
        guard?.(reference);
        const existing = guard;
        const validate = guardObservation(identity, reference, step, screenAvailable);
        guard = view => { existing?.(view); validate(view); };
        if (point) recorded = await describeTap(device, identity, reference, point, signal);
      }
      const result = await executeStep(device, identity, step, capture, signal,
        step.kind === 'tap' ? { commentClosed: value => { proof = value; } } : screenAvailable);
      if (job.conversation && step.kind === 'waitFor') {
        const view = await device.snapshot();
        screenAvailable(view);
        if (view.visualFallback) throw Error('LAYOUT_UNAVAILABLE');
        const hits = matchingControls(view, step.selector);
        if (hits.length !== (step.state === 'visible' ? 1 : 0)) throw Error('STALE_OBSERVATION');
        recorded = recordStep(view, raw, hits[0]);
      }
      if (request.preview && proof) {
        const verified = proof;
        let displayed: View | undefined;
        frame = await this.captures.frameResult(run, verified.view, view => { displayed = view; });
        if (displayed) {
          const state = commentCloseState(displayed, verified.view, verified.close, verified.original);
          if (state !== 'closed') throw new CommentCloseUnverified(state === 'open', displayed);
        }
      }
      if (recorded && job.conversation) this.results.confirm(row, job, recorded);
      const skillStep = manual ? recorded : undefined;
      const skillLaunch = skillStep && await resolveLaunch(device, skillStep, signal);
      this.results.event(row.id, 'step.result', {
        index: 1, action: result.action, status: 'succeeded',
        durationMs: Math.round(performance.now() - started),
      });
      return {
        status: 'succeeded',
        result: {
          kind: 'step', action: result.action, observationId: input.observationId,
          visualFallback: visualFallback || undefined,
          ...(skillStep && { skillStep, skillList, skillLaunch }),
          foregroundApp: 'foregroundApp' in result ? result.foregroundApp : undefined,
          foregroundVerified: 'foregroundVerified' in result ? result.foregroundVerified : undefined,
          inputVerified: 'inputVerified' in result ? result.inputVerified : undefined,
          ...('commentPanelClosed' in result && result.commentPanelClosed
            ? { commentPanelClosed: true, tapPoint: result.tapPoint } : {}),
          ...(frame ?? (request.preview ? await this.captures.frameResult(run) : {})),
          conversationId: job.conversation?.id, turn: job.conversation?.turn,
        },
      };
    } catch (error) {
      const final = failed(signal, reason(error));
      if (!signal.aborted && (error instanceof CommentCloseUnverified ||
          (step.kind === 'tap' && reason(error) === 'STALE_OBSERVATION'))) {
        if (reason(error) === 'STALE_OBSERVATION' && typeof input.observationId === 'string')
          this.captures.invalidate(input.observationId, row.deviceId);
        final.status = error instanceof CommentCloseUnverified ? 'needs_review' : 'cancelled';
        final.result = { kind: 'step', action: step.kind, observationId: input.observationId,
          ...(frame ?? (request.preview ? await this.captures.frameResult(run,
            error instanceof CommentCloseUnverified ? error.view : undefined) : {})) };
      }
      this.results.event(row.id, 'step.result', {
        index: 1, action: step.kind, status: final.status, error: final.reason,
        durationMs: Math.round(performance.now() - started),
      });
      return final;
    }
  }
}
