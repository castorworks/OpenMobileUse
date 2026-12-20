import { createHash, randomUUID } from 'node:crypto';
import { bluetoothTask } from '../../ai/agent/agent.js';
import { continuationReply, continuing } from '../../ai/conversation/continuation.js';
import { resolvePortableSkill } from '../../automation/workflows/portable.js';
import { compileScript } from '../../automation/runner.js';
import { parseSkillInvocation } from '../../automation/workflows/discovery.js';
import { isSkillArguments } from '../../automation/workflows/parameters.js';
import { compileStep } from '../../automation/scripts/compiler.js';
import { object } from '../../shared/validation.js';
import { parseTask } from '../../automation/tasks/task.js';
import { connectionError } from '../../devices/doctor.js';
import { reason } from '../../execution/observation.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import type { CommandStep, Platform } from '../../devices/types.js';
import { active, clock, ServiceError, type RunData, type RunStore } from '../../storage/run-store.js';
import { servicePlatforms } from '../devices/drivers.js';
import type { DeviceRegistry } from '../devices/registry.js';
import type { LiveControls } from '../devices/live-controls.js';
import { requireObservation } from './capture.js';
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

function localInvocation(message: string) {
  try { return parseSkillInvocation(message); }
  catch { throw new ServiceError(422, 'INVALID_SKILL_ARGUMENTS'); }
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
    const { data, store } = this.options;
    const existing = data.db.prepare('SELECT runId,digest FROM service_idempotency WHERE subject = ? AND key = ?')
      .get(principal.subject, key);
    if (!existing) return;
    if (existing.digest !== checksum) throw new ServiceError(409, 'IDEMPOTENCY_CONFLICT');
    return store.summary(store.runRow(String(existing.runId)));
  }

  private scriptBody(request: RunRequest, principal: ServicePrincipal) {
    if (typeof request.input.scriptId !== 'string') return request.input.script;
    const { resources } = this.options;
    if (!resources.resolveScript) throw new ServiceError(404, 'UNKNOWN_SCRIPT');
    return resources.resolveScript(principal, request.input.scriptId,
      typeof request.input.scriptETag === 'string' ? request.input.scriptETag : undefined);
  }

  private async prepare(request: RunRequest, principal: ServicePrincipal, platform: Platform): Promise<Job> {
    const { data, resources, profiles } = this.options;
    const { input, kind } = request;
    if (kind === 'script') {
      if (input.skill !== undefined) {
        if (Object.keys(input).some(key => !['skill', 'skillArgs', 'repeat'].includes(key))) throw new ServiceError(422, 'INVALID_SKILL');
        if (input.skillArgs !== undefined && !isSkillArguments(input.skillArgs)) throw new ServiceError(422, 'INVALID_SKILL_ARGUMENTS');
        try {
          const script = await resolvePortableSkill(input.skill, platform, input.skillArgs);
          return { inlineSkill: true, script };
        } catch (error) {
          const code = reason(error);
          throw new ServiceError(422, ['SKILL_PLATFORM_MISMATCH', 'INVALID_SKILL_ARGUMENTS'].includes(code) ? code : 'INVALID_SKILL');
        }
      }
      if (input.skillId !== undefined || input.skillVersion !== undefined || input.skillArgs !== undefined) {
        if (typeof input.skillId !== 'string' || typeof input.skillVersion !== 'number' ||
            Object.keys(input).some(key => !['skillId', 'skillVersion', 'skillArgs', 'repeat'].includes(key)))
          throw new ServiceError(422, 'INVALID_SKILL');
        if (input.skillArgs !== undefined && !isSkillArguments(input.skillArgs))
          throw new ServiceError(422, 'INVALID_SKILL_ARGUMENTS');
        if (!resources.resolveSkill) throw new ServiceError(404, 'UNKNOWN_SKILL');
        // Store the validated expansion with the job. A queued run must not
        // pick up a different definition or dependency after acceptance.
        try {
          const script = await resources.resolveSkill(input.skillId, input.skillVersion, platform, input.skillArgs);
          await compileScript(script, platform);
          return { script };
        } catch (error) {
          const code = reason(error);
          if (code === 'UNKNOWN_SKILL') throw new ServiceError(404, code);
          throw new ServiceError(422, ['SKILL_PLATFORM_MISMATCH', 'INVALID_SKILL_ARGUMENTS'].includes(code)
            ? code : 'INVALID_SKILL');
        }
      }
      const script = this.scriptBody(request, principal);
      try { await compileScript(script, platform); }
      catch (error) { throw new ServiceError(422, reason(error), (error as Error).message); }
      return { script };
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
        if (compiled.observation || compiled.step.kind === 'recentApps') throw Error('INVALID_STEP');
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
      if (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 2000)
        throw new ServiceError(422, 'INVALID_MESSAGE');
      if (localInvocation(input.message)) return {};
      // A saved search plan or local invocation can resume without a model.
      // Verify the host checkpoint after checking the conversation and ETag.
      if (!profiles.length && input.conversationId && !input.modelProfile && !input.useImages &&
          continuationReply(input.message)) return {};
    }
    const profile = requireProfile(profiles, typeof input.modelProfile === 'string' ? input.modelProfile : undefined);
    if (input.useImages === true && !profile.allowsImages) throw new ServiceError(403, 'MODEL_IMAGES_FORBIDDEN');
    if (kind === 'chat') return { modelProfile: profile.id };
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
    return { task: input.task, modelProfile: profile.id };
  }

  async submit(request: RunRequest, principal: ServicePrincipal, idempotencyKey: string) {
    const { data, store, devices, resources, limits, checkAuthorization, accepting, hasPending, schedule } = this.options;
    if (!accepting()) throw new ServiceError(503, 'SERVICE_UNAVAILABLE');
    checkAuthorization(principal, request);
    const checksum = digest(request);
    const replay = this.existingRequest(principal, idempotencyKey, checksum);
    if (replay) return replay;
    const { deviceId, kind, input } = request;
    const device = devices.getDevice(deviceId);
    if (kind !== 'diagnose' && device.state !== 'available')
      throw new ServiceError(409, device.errorCode ?? connectionError(devices.transport(deviceId)));
    if (!['capture', 'diagnose'].includes(kind) && device.needsReview)
      throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
    if (request.timeoutMs && request.timeoutMs > limits.maximumTimeoutMs)
      throw new ServiceError(422, 'RUN_TIMEOUT_LIMIT');
    const job = await this.prepare(request, principal, device.platform);
    // The HTTP contract validates the shape. The service repeats the checks that can change during prepare.
    let inlineId: string | undefined;
    const accepted = data.transaction(() => {
      checkAuthorization(principal, request);
      const prior = this.existingRequest(principal, idempotencyKey, checksum);
      if (prior) return prior;
      if (!accepting()) throw new ServiceError(503, 'SERVICE_UNAVAILABLE');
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
      if (!['capture', 'diagnose'].includes(kind) && hasPending(deviceId))
        throw new ServiceError(409, 'PENDING_ACTION_REVIEW_REQUIRED');
      if (kind === 'script' && typeof input.scriptId === 'string' &&
          digest(this.scriptBody(request, principal)) !== digest(job.script))
        throw new ServiceError(412, 'SCRIPT_CHANGED');
      const id = randomUUID();
      const message = kind === 'chat' ? String(input.message) : undefined;
      if (kind === 'chat' || (kind === 'step' && typeof input.conversationId === 'string')) {
        if (!resources.beginConversation) throw new ServiceError(503, 'CONVERSATION_STORAGE_UNAVAILABLE');
        job.conversation = resources.beginConversation(principal, request, id);
        if (message && !job.modelProfile && continuationReply(message)) {
          const { id, turn, dialogue } = job.conversation;
          const last = (dialogue ?? resources.conversationDialogue?.(principal, id, turn))?.at(-1);
          const previous = continuing(message, last?.reason) && resources.previousCheckpoint?.(principal, id, turn);
          if (!previous || (!previous.collection && !localInvocation(previous.request)))
            throw new ServiceError(422, 'MODEL_PROFILE_UNAVAILABLE');
        }
        if ((kind === 'step' || input.record !== false) && job.conversation.remainingSteps === 0)
          throw new ServiceError(422, 'RECORDING_FULL');
      }
      const queued = request.onBusy === 'queue';
      const queueUntil = queued ? Date.now() + (request.startWithinMs ?? 0) : null;
      let title: string | undefined;
      if (job.inlineSkill || (kind === 'step' && input.recordSkill === true)) inlineId = id;
      if (message) title = message.trim().slice(0, 64);
      else if (kind === 'script' && typeof input.skillId === 'string')
        title = input.skillId + '@' + String(input.skillVersion);
      else if (kind === 'script' && typeof input.scriptId === 'string')
        title = resources.scriptTitle?.(principal, input.scriptId);
      data.db.prepare(`
        INSERT INTO service_runs(id,owner,deviceId,kind,status,title,principal,request,job,createdAt,queueUntil,conversationId)
        VALUES(?,?,?,?,'queued',?,?,?,?,?,?,?)
      `).run(id, principal.subject, deviceId, kind, title ?? null, JSON.stringify(principal),
        JSON.stringify(job.inlineSkill ? { ...request, input: { repeat: input.repeat } } :
          inlineId ? { ...request, input: { recordSkill: true } } : request),
        JSON.stringify(job.inlineSkill ? { inlineSkill: true } : job), clock(), queueUntil, job.conversation?.id ?? null);
      data.db.prepare('INSERT INTO service_idempotency(subject,key,digest,runId) VALUES(?,?,?,?)')
        .run(principal.subject, idempotencyKey, checksum, id);
      store.event(id, 'run.status', { status: 'queued' });
      return store.summary(store.runRow(id));
    });
    if (inlineId) {
      if (job.inlineSkill) store.inlineSkills.set(inlineId, job.script);
      else store.manualInputs.set(inlineId, input);
    }
    setImmediate(schedule);
    return accepted;
  }
}
