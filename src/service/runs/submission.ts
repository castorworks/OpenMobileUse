import { createHash, randomUUID } from 'node:crypto';
import { bluetoothTask } from '../../ai/agent/agent.js';
import { continuationReply, continuing } from '../../ai/conversation/continuation.js';
import { isRetiredInvocation, localOperation, permitsLocal } from '../../ai/conversation/local.js';
import { compileStep } from '../../execution/steps.js';
import { object } from '../../shared/validation.js';
import { parseTask } from '../../automation/tasks/task.js';
import { prepareReplay } from '../../automation/recording/replay.js';
import { connectionError } from '../../devices/doctor.js';
import { reason } from '../../execution/observation.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import type { CommandStep, Platform } from '../../devices/types.js';
import { active, clock, kinds, ServiceError, type RunData, type RunStore } from '../../storage/run-store.js';
import { servicePlatforms } from '../devices/drivers.js';
import type { DeviceRegistry } from '../devices/registry.js';
import type { LiveControls } from '../devices/live-controls.js';
import { chatConstraints } from './chat-options.js';
import { directRecording, recordingCommand, recordingManagement, resolveRecordingOptions } from '../recording/commands.js';
import { recordingSettings } from '../recording/options.js';
import { requireObservation, resolveControlRef } from './capture.js';
import type { Job, ModelProfile, RunLimits, RunRequest, RunResources, ServicePrincipal } from './contracts.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) {
    return '{' + Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function digest(value: unknown) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function requireProfile(profiles: readonly ModelProfile[], name?: string) {
  const profile = name ? profiles.find(({ id }) => id === name) : profiles[0];
  if (!profile) throw new ServiceError(422, 'MODEL_PROFILE_UNAVAILABLE');
  return profile;
}

// Only the host selects an additional image recipient. Resolve one exact ID,
// without falling back to the default profile or following another link.
export function imageLocator(profiles: readonly ModelProfile[], planner: ModelProfile) {
  if (planner.allowsImages !== true) throw new ServiceError(403, 'MODEL_IMAGES_FORBIDDEN');
  const id = planner.locatorProfile;
  if (id === undefined) return;
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || id === planner.id)
    throw new ServiceError(400, 'INVALID_MODEL_PROFILE');
  const [locator, duplicate] = profiles.filter(profile => profile.id === id);
  if (duplicate) throw new ServiceError(400, 'INVALID_MODEL_PROFILE');
  if (!locator) throw new ServiceError(422, 'MODEL_PROFILE_UNAVAILABLE');
  if (locator.allowsImages !== true) throw new ServiceError(403, 'MODEL_IMAGES_FORBIDDEN');
  if (locator.locatorFormat !== undefined && locator.locatorFormat !== 'point-1000')
    throw new ServiceError(400, 'INVALID_MODEL_PROFILE');
  return locator;
}

// A local invocation can contain private arguments. It cannot be converted
// to a model turn by attaching a guide or through automatic discovery.
export function resolveChatGuide(resources: RunResources, principal: ServicePrincipal, platform: Platform,
  query: string, ref?: unknown, direct?: ReturnType<typeof localOperation>) {
  if (isRetiredInvocation(query)) throw new ServiceError(422, 'UNSUPPORTED_COMMAND');
  if (ref === undefined) {
    if (!direct) return resources.chatGuide?.(principal, platform, query);
    return;
  }
  if (direct || !object(ref) || Object.keys(ref).length !== 2 ||
      typeof ref.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ref.id) ||
      typeof ref.version !== 'number' || !Number.isInteger(ref.version) || ref.version < 1 || ref.version > 2147483647)
    throw new ServiceError(422, 'INVALID_GUIDE_REQUEST');
  const guide = resources.chatGuide?.(principal, platform, query, { id: ref.id, version: ref.version });
  if (!guide || guide.id !== ref.id) throw new ServiceError(404, 'GUIDE_NOT_FOUND');
  if (guide.version !== ref.version) throw new ServiceError(412, 'GUIDE_VERSION_MISMATCH');
  return guide;
}

interface SubmissionOptions {
  data: RunData;
  store: RunStore;
  devices: DeviceRegistry;
  controls: LiveControls;
  resources: RunResources;
  profiles: readonly ModelProfile[];
  limits: RunLimits;
  checkAuthorization(principal: ServicePrincipal, request: RunRequest): void;
  hasPending(deviceId: string): boolean;
  touching(deviceId: string): boolean;
  recording(deviceId: string): boolean;
  recordingLease(deviceId: string): boolean;
  accepting(): boolean;
  schedule(): void;
}

export class RunSubmission {
  constructor(private readonly options: SubmissionOptions) {}

  listTasks() {
    return [{ id: bluetoothTask, goal: bluetoothDefinition.goal, platforms: [...servicePlatforms] }];
  }

  getTask(id: string) {
    const task = this.listTasks().find((entry) => entry.id === id);
    if (!task) throw new ServiceError(404, 'UNKNOWN_TASK');
    return task;
  }

  private existingRequest(principal: ServicePrincipal, key: string, checksum: string) {
    const { data, store, limits } = this.options;
    const existing = data.db.prepare('SELECT runId,digest FROM service_idempotency WHERE subject = ? AND key = ?')
      .get(principal.subject, key);
    if (!existing) {
      const expired = data.db.prepare(`SELECT runId,digest FROM service_expired_runs
        WHERE subject=? AND key=? AND finishedAt>=?`).get(principal.subject, key,
          new Date(Date.now() - limits.runRetentionMs).toISOString());
      if (!expired) return;
      if (expired.digest !== checksum) throw new ServiceError(409, 'IDEMPOTENCY_CONFLICT');
      throw new ServiceError(409, 'IDEMPOTENCY_RESULT_EXPIRED', String(expired.runId));
    }
    if (existing.digest !== checksum) throw new ServiceError(409, 'IDEMPOTENCY_CONFLICT');
    return store.summary(store.runRow(String(existing.runId)));
  }

  private async prepare(request: RunRequest, principal: ServicePrincipal, platform: Platform,
    command?: Job['recordingCommand']): Promise<Job> {
    const { data, resources, profiles } = this.options;
    const { input, kind } = request;
    if (!kinds.includes(kind)) throw new ServiceError(422, 'INVALID_REQUEST');
    if (kind !== 'chat' && input.guideRef !== undefined) throw new ServiceError(422, 'INVALID_GUIDE_REQUEST');
    if (kind === 'replay') {
      if (request.onBusy === 'queue' || request.preview || Object.keys(input).some(key => key !== 'recording'))
        throw new ServiceError(422, 'INVALID_RECORDING');
      try { await prepareReplay(input.recording, platform); }
      catch (error) { throw new ServiceError(422, reason(error)); }
      return {};
    }
    if (kind === 'step') {
      if (input.recordSkill === true && (input.conversationId !== undefined || input.conversationETag !== undefined ||
          request.onBusy === 'queue')) throw new ServiceError(422, 'INVALID_STEP');
      if (object(input.step) && input.step.action === 'ensureDeviceReady') {
        if (Object.keys(input.step).length !== 1 || Object.keys(input).some(key => key !== 'step'))
          throw new ServiceError(422, 'INVALID_STEP');
        return {};
      }
      let step: CommandStep;
      try {
        const compiled = await compileStep(input.step, platform);
        if (compiled.observation) throw Error('INVALID_STEP');
        step = compiled.step;
        const gesture = step.kind === 'swipe' || (step.kind === 'tap' && 'point' in step) ||
          (input.recordSkill === true && step.kind === 'longPress');
        if (input.recordSkill === true && step.kind === 'waitFor') throw Error('INVALID_STEP');
        if (input.livePreview !== undefined) {
          if (input.observationId !== undefined || request.onBusy === 'queue' || request.preview ||
              (!gesture && !(step.kind === 'back' && !step.selector))) throw Error('INVALID_STEP');
        } else if ((gesture || 'point' in step || step.kind === 'drag' || step.kind === 'editMenu') &&
            typeof input.observationId !== 'string') throw Error('OBSERVATION_REQUIRED');
      } catch (error) {
        throw new ServiceError(422, reason(error));
      }
      if (typeof input.observationId === 'string') {
        requireObservation(data.db, input.observationId, request.deviceId, undefined, step);
      }
      return {};
    }
    if (kind === 'capture' || kind === 'diagnose') return {};
    if (kind === 'chat') {
      const constraints = chatConstraints(input.constraints);
      if (command?.action === 'assess' && constraints?.mode && constraints.mode !== 'operate')
        throw new ServiceError(422, 'ACTION_NOT_AUTHORIZED');
      if (input.maxModelCalls !== undefined && (typeof input.maxModelCalls !== 'number' ||
          !Number.isSafeInteger(input.maxModelCalls) || input.maxModelCalls < 1 || input.maxModelCalls > 10_000))
        throw new ServiceError(422, 'INVALID_MODEL_CALL_LIMIT');
      if (input.maxContinuations !== undefined &&
          (typeof input.maxContinuations !== 'number' || ![0, 1, 2].includes(input.maxContinuations)))
        throw new ServiceError(422, 'INVALID_CONTINUATION_LIMIT');
      if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 2000)
        throw new ServiceError(422, 'INVALID_MESSAGE');
      if (isRetiredInvocation(input.message)) throw new ServiceError(422, 'UNSUPPORTED_COMMAND');
      if (directRecording(command)) {
        if (input.guideRef) throw new ServiceError(422, 'INVALID_GUIDE_REQUEST');
        return { recordingCommand: command };
      }
      const direct = localOperation(input.message);
      if (direct && !permitsLocal(direct, constraints?.mode))
        throw new ServiceError(422, 'ACTION_NOT_AUTHORIZED');
      if (input.guideRef !== undefined) {
        // Keep just the reference in the job. Reopen it with current grants after queueing.
        resolveChatGuide(resources, principal, platform, input.message, input.guideRef, direct);
      } else {
        if (direct) return {};
        // Only a local invocation can resume without a model.
        // Verify the host checkpoint after checking the conversation and ETag.
        if (!profiles.length && input.conversationId && !input.modelProfile && !input.useImages &&
            continuationReply(input.message)) return {};
      }
    }
    const profile = requireProfile(profiles, typeof input.modelProfile === 'string' ? input.modelProfile : undefined);
    const locator = input.useImages === true ? imageLocator(profiles, profile) : undefined;
    const models = { modelProfile: profile.id, locatorProfile: locator?.id };
    if (kind === 'chat') return { ...models, recordingCommand: command };
    if (typeof input.taskId === 'string') {
      this.getTask(input.taskId);
      if (input.useImages === true) throw new ServiceError(422, 'TASK_HAS_NO_VISUAL_ACTIONS');
      return { modelProfile: profile.id };
    }
    try {
      const task = await parseTask(input.task, platform);
      if (input.useImages === true && !task.actions.some((action) => action.visual))
        throw Error('TASK_HAS_NO_VISUAL_ACTIONS');
    } catch (error) {
      throw new ServiceError(422, reason(error));
    }
    return { task: input.task, ...models };
  }

  async submit(request: RunRequest, principal: ServicePrincipal, idempotencyKey: string) {
    const { data, store, devices, limits, checkAuthorization, accepting, schedule } = this.options;
    if (!accepting()) throw new ServiceError(503, 'SERVICE_UNAVAILABLE');
    checkAuthorization(principal, request);
    const checksum = digest(request);
    const replay = this.existingRequest(principal, idempotencyKey, checksum);
    if (replay) return replay;
    // Freeze the service default after hashing so retries keep their original identity.
    if (request.kind === 'chat' && request.input.maxModelCalls === undefined)
      request = { ...request, input: { ...request.input, maxModelCalls: limits.defaultMaxModelCalls } };
    let command = request.kind === 'chat' && typeof request.input.message === 'string'
      ? recordingCommand(request.input.message) : undefined;
    // Explicit API settings already specify the caller's recording contract.
    if (command?.action === 'assess' && request.input.screenRecording !== undefined) command = undefined;
    if (command?.action === 'start' && command.route && devices.deviceRow(request.deviceId).platform !== 'android')
      delete command.route;
    if (request.kind === 'chat' && command) {
      const screenRecording = resolveRecordingOptions(command, request.input.screenRecording);
      if (screenRecording) request = { ...request, input: { ...request.input, screenRecording } };
    }
    // Hash the caller's request first so retries still work after observation expiry.
    if (request.kind === 'step' && object(request.input.step) && request.input.step.ref !== undefined) {
      const step = resolveControlRef(data.db, request.deviceId, request.input.observationId, request.input.step);
      request = { ...request, input: { ...request.input, step } };
    }
    const { deviceId, kind, input } = request;
    const device = devices.getDevice(deviceId);
    if (input.screenRecording !== undefined) {
      if (request.kind !== 'agent' && request.kind !== 'chat') throw new ServiceError(422, 'INVALID_RECORDING_OPTIONS');
      const settings = recordingSettings(request.input.screenRecording!, device.platform);
      const policy = request.input.screenRecording!.startPolicy;
      if (policy !== undefined) {
        const direct = directRecording(command);
        if (!['before_task', 'on_target', 'after_success', 'immediate'].includes(policy) ||
            (policy === 'immediate') !== direct ||
            (policy === 'before_task' && settings.mode !== 'timed') ||
            (policy === 'on_target' && (kind !== 'chat' || settings.mode === 'timed')))
          throw new ServiceError(422, 'INVALID_RECORDING_OPTIONS');
      }
      if (request.kind === 'chat' && request.input.constraints?.mode === 'observe' &&
          (settings.fromStart || (settings.count ?? 1) > 1 || (command?.action === 'start' && command.route)))
        throw new ServiceError(422, 'ACTION_NOT_AUTHORIZED');
    }
    // ADB screen recording works even when an external Appium server is down.
    if (kind !== 'diagnose' && !recordingManagement(command) && device.state !== 'available' &&
        !(directRecording(command) && device.state === 'driver_unavailable' && devices.transport(deviceId).available))
      throw new ServiceError(409, device.errorCode ?? connectionError(devices.transport(deviceId)));
    if (!recordingManagement(command) && !['capture', 'diagnose'].includes(kind) && device.needsReview)
      throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
    if (request.timeoutMs && request.timeoutMs > limits.maximumTimeoutMs)
      throw new ServiceError(422, 'RUN_TIMEOUT_LIMIT');
    const job = await this.prepare(request, principal, device.platform, command);
    // The HTTP contract validates the shape. The service repeats the checks that can change during prepare.
    const { run: accepted, created } = data.transaction(() => this.enqueue(request, principal, job, idempotencyKey, checksum));
    if (created && (kind === 'replay' || (kind === 'step' && input.recordSkill === true)))
      store.transientInputs.set(accepted.id, structuredClone(input));
    setImmediate(schedule);
    return accepted;
  }

  // Called synchronously after publishing the terminal turn in the SAME transaction.
  // Only the scheduler can see the child after both the link and job commit.
  continueChat(id: string, request: RunRequest, principal: ServicePrincipal, job: Job) {
    const remaining = request.input.maxContinuations ?? 2;
    if (request.kind !== 'chat' || typeof remaining !== 'number' || ![1, 2].includes(remaining) ||
        !job.conversation || !job.modelProfile) return;
    const { data, store, resources, devices } = this.options;
    const row = store.runRow(id);
    if (row.status !== 'failed' || row.reason !== 'TIME_BUDGET' || row.cancelRequestedAt ||
        row.cleanupError || !row.result) return;
    const receipt = JSON.parse(row.result);
    const remainingCalls = Number(request.input.maxModelCalls ?? 256) - receipt.modelCalls;
    let screenRecording = request.input.screenRecording;
    if (screenRecording?.startPolicy === 'before_task') {
      const video = receipt.screenRecording;
      if (video?.status !== 'completed' || !video.durationMs || video.stopReason === 'duration') return;
      const seconds = (screenRecording.durationSeconds ?? 0) - Math.ceil(video.durationMs / 1000);
      if (seconds < 1) return;
      screenRecording = { ...screenRecording, durationSeconds: seconds };
    }
    if (!Number.isSafeInteger(remainingCalls) || remainingCalls <= 0) return;
    const { id: conversationId, turn } = job.conversation;
    if (!receipt.autoContinuable || receipt.replyRequested !== false || receipt.turn !== turn ||
        receipt.conversationId !== conversationId) return;
    data.db.exec('SAVEPOINT continue_chat');
    try {
      const conversationETag = resources.continuationTag?.(principal, conversationId, turn);
      const state = resources.previousCheckpoint?.(principal, conversationId, turn + 1);
      if (!conversationETag || !state || state.review || !state.request || localOperation(state.request))
        throw Error('RESUME_REVIEW_REQUIRED');
      const device = devices.getDevice(row.deviceId);
      if (device.state !== 'available' || device.needsReview) throw Error('DEVICE_UNAVAILABLE');
      const next: RunRequest = {
        deviceId: row.deviceId, kind: 'chat', preview: request.preview, timeoutMs: request.timeoutMs, onBusy: 'reject',
        input: { message: /\p{Script=Han}/u.test(state.request) ? '继续' : 'Continue', conversationId, conversationETag,
          modelProfile: job.modelProfile, useImages: request.input.useImages, record: request.input.record,
          screenRecording,
          constraints: chatConstraints(request.input.constraints, state.constraints),
          maxModelCalls: remainingCalls, maxContinuations: remaining - 1 },
      };
      const { run: child } = this.enqueue(next, principal, { modelProfile: job.modelProfile, locatorProfile: job.locatorProfile },
        randomUUID(), digest(next));
      data.db.prepare("UPDATE service_runs SET result=json_set(result,'$.continuedBy',?) WHERE id=?").run(child.id, id);
    } catch (error) {
      // Never lose the completed turn if the device is busy or the grant changed.
      data.db.exec('ROLLBACK TO continue_chat');
      store.event(id, 'run.progress', { name: 'continuation.skipped',
        status: error instanceof ServiceError ? error.code : reason(error) });
    } finally {
      data.db.exec('RELEASE continue_chat');
    }
  }

  private enqueue(request: RunRequest, principal: ServicePrincipal, job: Job, idempotencyKey: string, checksum: string) {
    const { data, store, devices, resources, limits, checkAuthorization, accepting, hasPending } = this.options;
    const { deviceId, kind, input } = request;
    const manual = kind === 'step' && input.recordSkill === true;
    checkAuthorization(principal, request);
    const prior = this.existingRequest(principal, idempotencyKey, checksum);
    if (prior) return { run: prior, created: false };
    if (!accepting()) throw new ServiceError(503, 'SERVICE_UNAVAILABLE');
    if ((input.screenRecording || job.recordingCommand?.action === 'assess') && this.options.recording(deviceId))
      throw new ServiceError(409, 'RECORDING_BUSY');
    if (this.options.recordingLease(deviceId) && !directRecording(job.recordingCommand))
      throw new ServiceError(409, 'RECORDING_BUSY');
    if (this.options.touching(deviceId)) throw new ServiceError(409, 'DEVICE_BUSY');
    if (input.livePreview !== undefined) {
      if (kind !== 'step') throw new ServiceError(422, 'INVALID_STEP');
      this.options.controls.check(request, principal, devices.transport(deviceId));
    }
    const count = Number(data.db.prepare(
      `SELECT COUNT(*) AS n FROM service_runs WHERE deviceId = ? AND status IN ${active}`,
    ).get(deviceId)?.n);
    if (request.onBusy !== 'queue' && count > 0) throw new ServiceError(409, 'DEVICE_BUSY');
    if (request.onBusy === 'queue' && count > limits.queuePerDevice)
      throw new ServiceError(429, 'DEVICE_QUEUE_FULL');
    // A queued request cannot invalidate the earlier task's reservation
    // between navigation and acquisition of the playback lease.
    if (count > 0 && data.db.prepare(
      `SELECT 1 FROM service_runs WHERE deviceId=? AND status IN ${active}
        AND (json_extract(request,'$.input.screenRecording') IS NOT NULL
          OR json_extract(job,'$.recordingCommand.action')='assess') LIMIT 1`
    ).get(deviceId)) throw new ServiceError(409, 'RECORDING_BUSY');
    if (!recordingManagement(job.recordingCommand) && !['capture', 'diagnose'].includes(kind) && hasPending(deviceId))
      throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
    const id = randomUUID();
    const message = kind === 'chat' ? String(input.message) : undefined;
    if (kind === 'chat' || (kind === 'step' && typeof input.conversationId === 'string')) {
      if (!resources.beginConversation) throw new ServiceError(503, 'CONVERSATION_STORAGE_UNAVAILABLE');
      job.conversation = resources.beginConversation(principal, request, id);
      if (message && !job.modelProfile && continuationReply(message)) {
        const { id, turn, dialogue } = job.conversation;
        const last = (dialogue ?? resources.conversationDialogue?.(principal, id, turn))?.at(-1);
        const previous = continuing(message, last?.reason) && resources.previousCheckpoint?.(principal, id, turn);
        if (!previous || !localOperation(previous.request))
          throw new ServiceError(422, 'MODEL_PROFILE_UNAVAILABLE');
      }
      if (!directRecording(job.recordingCommand) && (kind === 'step' || input.record !== false) && job.conversation.remainingSteps === 0)
        throw new ServiceError(422, 'RECORDING_FULL');
    }
    const queued = request.onBusy === 'queue';
    const queueUntil = queued ? Date.now() + (request.startWithinMs ?? 0) : null;
    const title = message?.trim().slice(0, 64);
    data.db.prepare(`
      INSERT INTO service_runs(id,owner,deviceId,kind,status,title,principal,request,job,createdAt,queueUntil,conversationId)
      VALUES(?,?,?,?,'queued',?,?,?,?,?,?,?)
    `).run(id, principal.subject, deviceId, kind, title ?? null, JSON.stringify(principal),
      JSON.stringify(kind === 'replay' ? { ...request, input: {} } :
        manual ? { ...request, input: { recordSkill: true } } : request),
      JSON.stringify(job), clock(), queueUntil, job.conversation?.id ?? null);
    data.db.prepare('INSERT INTO service_idempotency(subject,key,digest,runId) VALUES(?,?,?,?)')
      .run(principal.subject, idempotencyKey, checksum, id);
    store.event(id, 'run.status', { status: 'queued' });
    return { run: store.summary(store.runRow(id)), created: true };
  }
}
