import { conversationLanguage, conversationText } from '../../ai/conversation/i18n.js';
import { conversationTimeLimitMs, runConversation, type ConversationResult } from '../../ai/conversation/conversation.js';
import { extractChatTask } from '../../ai/conversation/task-plan.js';
import { continuing } from '../../ai/conversation/continuation.js';
import { chatClient } from '../../ai/models/chat.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { describeTap, resolveLaunch } from '../../automation/recording/manual.js';
import { executeRound, type compileScript, type Progress } from '../../automation/runner.js';
import { compileStep } from '../../automation/scripts/compiler.js';
import { maxScriptSteps } from '../../automation/scripts/document.js';
import { parseSkillInvocation } from '../../automation/workflows/discovery.js';
import { popupAction } from '../../automation/workflows/operation-request.js';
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
import { requireProfile } from './submission.js';
import { conversationSkills, localHandoff, workflowDevice } from './workflows.js';

function roundReport(value: Awaited<ReturnType<typeof executeRound>>) {
  const { status } = value;
  return {
    status,
    steps: 'steps' in value ? value.steps : undefined,
    failedStep: 'failedStep' in value ? value.failedStep : undefined,
    reason: 'reason' in value ? value.reason : undefined,
    evidence: 'evidence' in value ? value.evidence : undefined,
  };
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
    script?: Awaited<ReturnType<typeof compileScript>>, task?: Awaited<ReturnType<typeof parseTask>>,
  ): Promise<Result> {
    const { row, request, job, platform, signal } = run;
    let { device } = run;
    if (request.kind === 'capture') return this.captures.capture(run);
    const profile = job.modelProfile ? requireProfile(this.profiles, job.modelProfile) : undefined;
    // Give large prompts more time for prefill while keeping the normal timeout for short requests.
    const requestTimeoutMs = profile?.config.contextTokens
      ? (bytes: number) => Math.max(15_000, Math.ceil(bytes / 20)) : 15_000;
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
    const direct = chatLink && !previous?.collection ? parseSkillInvocation(previous?.request ?? message) : undefined;
    const first = script?.kind === 'general' ? script.steps[0]?.action : undefined;
    const popup = first === 'dismissPopup' || first === 'skipAd' ? first : popupAction(direct?.id);
    // The source value is transient. Do not persist it as a preview image.
    const local = chatLink && !previous?.collection && !previous?.review
      ? await localHandoff(run, this.resources, previous?.request ?? message, direct) : undefined;
    const handoff = !!local || direct?.id === 'omu.handoff-text' ||
      script?.steps.some(s => 'action' in s && s.action === 'handoffText');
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
    if (prepareOnly || (request.kind !== 'step' && device.screen && !passive)) {
      try {
        await deviceSkills(device).ensureDeviceReady(signal, popup);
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
      return model(...args);
    });
    if (decide) decide.contextBytes = model?.contextBytes;
    if (request.kind === 'chat') {
      const conversation = job.conversation!;
      let confirmed = 0;
      const capture = input.record !== false;
      const remaining = () => (conversation.remainingSteps ?? maxScriptSteps) - confirmed;
      const skills = conversationSkills({
        run, resources: this.resources, results: this.results, progress, preview, local,
        check: () => { lastView = undefined; check(); },
        recording: capture ? {
          remaining,
          confirm: steps => {
            this.results.confirmSteps(row, job, steps);
            confirmed += steps.length;
          },
        } : undefined,
      });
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
      const task = await extractChatTask(message, previous, local ? undefined : decide, deadline, check, () => {
        // Planning can time out before the first device observation. Save
        // only the user's request until the host has verified a plan.
        if (!previous) this.resources.checkpoint?.(conversation.id, row.id, { request: message });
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
        skills,
        {
          previous, save: state => this.resources.checkpoint?.(conversation.id, row.id, state),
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
          modelCalls: task.modelCalls + chat.modelCalls, confirmedStepCount: confirmed,
          ...(chat.items && { items: chat.items }),
          ...(chat.partialItems && { partialItems: chat.partialItems }),
          ...(preview && !signal.aborted && chat.reason !== 'TIME_BUDGET'
            ? await this.captures.frameResult(run, initialView) : {}),
        },
      };
    }

    const rounds: ReturnType<typeof roundReport>[] = [];
    const repeat = Number(input.repeat ?? 1);
    if (preview) device = workflowDevice(device, check, preview);
    device = activeTaskDevice(device, platform, signal);
    for (let index = 0; index < repeat; index++) {
      check();
      const result = roundReport(await executeRound(
        device, platform + ':' + row.deviceId, { script, task, decide, vision: input.useImages === true }, signal, progress,
      ));
      this.results.roundSteps(row.id, result.steps);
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
    const manual = input.recordSkill === true;
    let skillList: string | undefined;
    const capture = (view: View) => {
      screenAvailable(view);
      guard?.(view);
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
