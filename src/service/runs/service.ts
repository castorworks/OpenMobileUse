import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { conversationTimeLimitMs } from '../../ai/conversation/conversation.js';
import { parseTask } from '../../automation/tasks/task.js';
import { connectionError, diagnose, diagnosticView } from '../../devices/doctor.js';
import type { Dispatch } from '../../devices/session.js';
import {
  androidVisualCheck, readObservation, reason, reportObservationCheck, withObservationChecks, withObservationReporter,
} from '../../execution/observation.js';
import type { CommentVideo } from '../../features/video/comment-panel.js';
import type { Target } from '../../devices/types.js';
import { ArtifactStore } from '../../storage/artifact-store.js';
import {
  active, kinds, RunStore, ServiceError, terminal, type RunFilter, type RunRow,
} from '../../storage/run-store.js';
import { NativeServiceDrivers, type ServiceDrivers } from '../devices/drivers.js';
import { DeviceRegistry } from '../devices/registry.js';
import { AntiIdle } from '../devices/anti-idle.js';
import { LiveControls, type ClipboardInput, type TouchInput } from '../devices/live-controls.js';
import { NativeGestures } from '../devices/native-gestures.js';
import { RunScheduler } from '../scheduler/scheduler.js';
import { serviceVersion } from '../version.js';
import { RunCaptures } from './capture.js';
import {
  json, type Job, type ModelProfile, type RunLimits, type RunRequest, type RunServiceOptions, type ServicePrincipal,
} from './contracts.js';
import { RunExecution, type ExecutionResult as Result } from './execution.js';
import { failed, RunResults } from './results.js';
import { RunSessions, type AcknowledgeInput } from './sessions.js';
import { RunSubmission } from './submission.js';

export { ServiceError, type RunData, type RunKind, type RunStatus } from '../../storage/run-store.js';
export type { ModelProfile, RunRequest, RunResources, RunServiceOptions, ServicePrincipal } from './contracts.js';

const day = 24 * 60 * 60 * 1000;

export class RunService {
  readonly antiIdle: AntiIdle;
  private readonly store: RunStore;
  private readonly db: DatabaseSync;
  private readonly artifacts: ArtifactStore;
  private readonly drivers: ServiceDrivers;
  private readonly profiles: ModelProfile[];
  private readonly submissions: RunSubmission;
  private readonly sessions: RunSessions;
  private readonly execution: RunExecution;
  private readonly results: RunResults;
  private readonly authorized?: RunServiceOptions['authorized'];
  private readonly limits: RunLimits;
  private readonly scheduler: RunScheduler;
  private readonly devices: DeviceRegistry;
  private readonly controls = new LiveControls();
  private readonly touches: NativeGestures;
  private readonly commentOrigins = new Map<string, CommentVideo>();
  private hostLock?: DatabaseSync;
  private interval?: NodeJS.Timeout;
  private retention?: Promise<void>;
  private ready = false;
  private draining = false;

  constructor(options: RunServiceOptions) {
    this.store = new RunStore(options.data);
    this.scheduler = new RunScheduler(this.store, {
      authorized: row => {
        try {
          this.checkAuthorization(json<ServicePrincipal>(row.principal), json<RunRequest>(row.request));
          return true;
        } catch { return false; }
      },
      cancel: id => this.cancelRun(id),
      fail: (row, reason) => this.results.finish(row, { status: 'failed', reason }),
      process: (row, controller) => this.process(row, controller),
    });
    this.db = options.data.db;
    this.profiles = options.profiles?.slice() ?? [];
    this.drivers = options.drivers ?? new NativeServiceDrivers({
      ...options.driverOptions,
      secretKeys: [
        ...options.driverOptions?.secretKeys ?? [],
        ...this.profiles.flatMap((profile) => profile.config.keyEnv ? [profile.config.keyEnv] : []),
      ],
    });
    this.devices = new DeviceRegistry(options.data, this.drivers, id => this.sessions.hasPending(id));
    this.antiIdle = new AntiIdle(this.db, this.devices, this.drivers);
    this.authorized = options.authorized;
    this.limits = {
      requestBytes: 8 * 1024 * 1024,
      queuePerDevice: 10,
      observationTtlMs: 60_000,
      maximumTimeoutMs: 900_000,
      defaultTimeoutMs: 300_000,
      runRetentionMs: 30 * day,
      eventRetentionMs: 7 * day,
      screenshotRetentionMs: day,
      runHistoryLimit: 256,
      ...options.limits,
    };
    this.artifacts = new ArtifactStore(options.data, this.store, options.artifactDir, this.limits.screenshotRetentionMs);

    const resources = options.resources ?? {};
    this.sessions = new RunSessions(this.db, this.devices, this.drivers, this.limits.defaultTimeoutMs, deviceId => {
      const touching = this.touches.owner(deviceId);
      if (touching) return touching;
      const running = this.scheduler.current(deviceId);
      return running && !terminal(this.store.head(running).status) ? running : undefined;
    });
    this.touches = new NativeGestures(this.devices, this.sessions, this.drivers);
    const captures = new RunCaptures(this.db, this.artifacts, this.limits.observationTtlMs,
      ({ row, request }, evidence, observedAt) => {
        this.checkAuthorization(json<ServicePrincipal>(row.principal), request);
        this.sessions.reconcile(row.deviceId, row.owner, evidence, observedAt);
      }, (id, blocked) => this.touches.screen(id, blocked));
    this.results = new RunResults(options.data, this.store, resources);
    this.execution = new RunExecution(this.profiles, resources, captures, this.artifacts, this.results);
    this.submissions = new RunSubmission({
      data: options.data,
      store: this.store,
      devices: this.devices,
      controls: this.controls,
      resources,
      profiles: this.profiles,
      limits: this.limits,
      checkAuthorization: (principal, request) => this.checkAuthorization(principal, request),
      hasPending: id => this.sessions.hasPending(id),
      touching: id => !!this.touches.owner(id),
      accepting: () => this.ready && !this.draining,
      schedule: () => this.scheduler.schedule(),
    });
  }

  async start() {
    if (this.ready) return;
    await this.artifacts.initialize();
    const shared = process.env.OMU_STATE_DIR || join(homedir(), '.openmobileuse');
    await mkdir(shared, { recursive: true, mode: 0o700 });
    this.hostLock = new DatabaseSync(join(shared, 'host-run.lock.sqlite'));
    try {
      this.hostLock.exec('BEGIN IMMEDIATE');
    } catch {
      this.hostLock.close();
      this.hostLock = undefined;
      throw new ServiceError(503, 'HOST_SERVICE_BUSY');
    }
    try {
      await this.sessions.recover();
      await this.results.recover((deviceId, runId) => this.sessions.hasPending(deviceId, runId));
      await this.artifacts.removeOrphans();
      this.ready = true;
      await this.devices.scan();
      this.antiIdle.start();
      this.scheduler.schedule();
      this.interval = setInterval(() => {
        this.scheduler.schedule();
        this.retention ??= this.artifacts.prune(this.limits, (deviceId, id) =>
          this.scheduler.current(deviceId) === id || this.sessions.hasPending(deviceId, id),
        ).catch(error => console.warn('RETENTION_FAILED', reason(error)))
          .finally(() => { this.retention = undefined; });
      }, 1000);
      this.interval.unref();
    } catch (error) {
      this.hostLock.close();
      this.hostLock = undefined;
      this.ready = false;
      throw error;
    }
  }

  async close() {
    this.draining = true;
    clearInterval(this.interval);
    await this.antiIdle.close();
    await this.scheduler.drain();
    await this.touches.close();
    await Promise.allSettled([this.devices.scanning, this.retention]);
    await this.sessions.closeIdle();
    await this.drivers.close();
    this.hostLock?.close();
    this.hostLock = undefined;
    this.ready = false;
  }

  capabilities() {
    const { requestBytes, queuePerDevice, observationTtlMs, maximumTimeoutMs, defaultTimeoutMs } = this.limits;
    const profileIds = new Set(this.profiles.map(profile => profile.id));
    return {
      ...serviceVersion,
      antiIdle: true,
      maxContinuations: 2,
      deviceMonitor: true,
      kinds: [...kinds],
      drivers: this.devices.statuses(),
      modelProfiles: this.profiles.map(({ id, allowsImages, locatorProfile, localLocator }) => ({
        id, allowsImages: allowsImages === true,
        ...(allowsImages && locatorProfile === undefined && localLocator && { locatorProfile: localLocator.id }),
        ...(locatorProfile && locatorProfile !== id && profileIds.has(locatorProfile) && { locatorProfile }),
      })),
      limits: { requestBytes, queuePerDevice, observationTtlMs, maximumTimeoutMs, defaultTimeoutMs },
    };
  }

  // Claim the idle interval synchronously with submit's in-transaction draining check.
  beginIdleShutdown() {
    if (!this.ready || this.draining || this.scheduler.busy || this.touches.busy ||
        this.db.prepare(`SELECT 1 FROM service_runs WHERE status IN ${active} LIMIT 1`).get()) return false;
    this.draining = true;
    return true;
  }

  listDevices(refresh = false, monitor = false) { return this.devices.listDevices(refresh, monitor); }
  screenState(id: string) { return this.devices.screenState(id); }
  getDevice(id: string) { return this.devices.getDevice(id); }
  previewSource(id: string, signal: AbortSignal, stillOnly: boolean, principal: ServicePrincipal,
    notify?: (ready: boolean, clipboard: boolean) => void) {
    const target = this.devices.transport(id);
    if (!target.available) throw new ServiceError(409, 'DEVICE_UNAVAILABLE');
    if (!this.drivers.preview) throw new ServiceError(503, 'LIVE_PREVIEW_UNAVAILABLE');
    const network = target.platform !== 'ios' && this.devices.getDevice(id).connection === 'network';
    const control = this.controls.open(id, target, principal, signal, stillOnly ? undefined : notify);
    return {
      frames: this.drivers.preview(target, signal, stillOnly, control.bind),
      // A TCP address can be reassigned between two independent captures.
      // Revalidate before exposing an image or a new video sequence.
      verifyNetwork: network ? async (deviceRestricted: boolean) => {
        await this.devices.scan(target.platform);
        this.devices.assertRoute(id, target);
        if (deviceRestricted && !this.devices.deviceRow(id).hardware) throw Error('DEVICE_IDENTITY_CONFLICT');
      } : undefined,
      control,
      checkAccess: (owner?: string) => {
        this.devices.assertRoute(id, target);
        const activeRun = this.scheduler.current(id);
        if (owner && activeRun && this.store.getRunOwner(activeRun) !== owner)
          throw new ServiceError(409, 'DEVICE_BUSY');
      },
    };
  }
  private nativeControl(id: string, principal: ServicePrincipal, input: TouchInput | ClipboardInput) {
    if (this.draining) throw new ServiceError(503, 'SERVICE_DRAINING');
    const target = this.devices.transport(id);
    if (!target.available) throw new ServiceError(409, 'DEVICE_UNAVAILABLE');
    return { target, channel: this.controls.channel(id, principal, input, target) };
  }
  touch(id: string, principal: ServicePrincipal, input: TouchInput) {
    const { target, channel } = this.nativeControl(id, principal, input);
    return this.touches.event(id, target, channel, input);
  }
  clipboard(id: string, principal: ServicePrincipal, input: ClipboardInput) {
    const { target, channel } = this.nativeControl(id, principal, input);
    return this.touches.clipboard(id, target, channel, input);
  }
  listTasks() { return this.submissions.listTasks(); }
  getTask(id: string) { return this.submissions.getTask(id); }
  listPendingActions(id: string) { return this.sessions.listPendingActions(id); }
  acknowledgeAction(deviceId: string, actionId: string, input: AcknowledgeInput, principal: ServicePrincipal) {
    return this.sessions.acknowledgeAction(deviceId, actionId, input, principal);
  }

  getRunOwner(id: string) { return this.store.getRunOwner(id); }
  getRun(id: string) { return this.store.getRun(id); }
  runHead(id: string) { return this.store.head(id); }
  listRuns(filter?: RunFilter) { return this.store.listRuns(filter); }
  events(id: string, after?: number, limit?: number) { return this.store.events(id, after, limit); }
  getArtifact(runId: string, artifactId: string) { return this.artifacts.get(runId, artifactId); }

  private checkAuthorization(principal: ServicePrincipal, request: RunRequest) {
    if (this.authorized?.(principal, request) === false) throw new ServiceError(403, 'FORBIDDEN');
  }

  submit(request: RunRequest, principal: ServicePrincipal, idempotencyKey: string) {
    return this.submissions.submit(request, principal, idempotencyKey);
  }

  cancelRun(id: string) {
    this.store.requestStop(id, 'CANCELLED', row =>
      this.results.finishInTransaction(row, { status: 'cancelled', reason: 'CANCELLED' }));
    const run = this.getRun(id);
    // A worker can already be scanning or waiting for a lock while its row is still queued.
    if (run.status === 'cancelling' || run.status === 'cancelled') this.scheduler.abort(run.deviceId, id);
    setImmediate(() => this.scheduler.schedule());
    return run;
  }

  private async process(row: RunRow, controller: AbortController) {
    const request = json<RunRequest>(row.request);
    const principal = json<ServicePrincipal>(row.principal);
    const job = json<Job>(row.job);
    const signal = controller.signal;
    if (terminal(this.store.head(row.id).status)) return;
    let expiry: NodeJS.Timeout | undefined;
    let started = false;
    let result: Result;
    try {
      if (!kinds.includes(request.kind) || row.kind !== request.kind) throw Error('UNSUPPORTED_COMMAND');
      if (request.kind === 'step' && request.input.recordSkill === true) {
        const input = this.store.manualInputs.get(row.id);
        if (!input) throw Error('RUN_INTERRUPTED');
        Object.assign(request.input, input);
      }
      this.checkAuthorization(principal, request);
      const livePlatform = request.input.livePreview !== undefined ? this.devices.deviceRow(row.deviceId).platform : undefined;
      // Both the iPhone stream and XCUITest are bound directly to its UDID.
      // Avoid a multi-second Xcode enumeration while the stream is open.
      if (livePlatform !== 'ios') await this.devices.scan(livePlatform);
      signal.throwIfAborted();
      if (row.queueUntil !== null && row.queueUntil <= Date.now()) throw Error('QUEUE_TIMEOUT');
      const target = this.devices.transport(row.deviceId);
      if (request.kind === 'diagnose' && !target.available) {
        this.store.claim(row.id);
        this.store.markRunning(row.id);
        result = this.offlineDiagnosis(row, target);
      } else {
        if (!target.available) throw Error(connectionError(target));
        if (this.devices.cleanupFailed.has(row.deviceId)) throw Error('DEVICE_SESSION_CLOSE_FAILED');
        let waitedForLock = false;
        for (;;) {
          try {
            result = await this.sessions.withLocks(row.deviceId, target, row.id, async (dispatch) => {
              signal.throwIfAborted();
              if (waitedForLock) {
                await this.devices.scan();
                signal.throwIfAborted();
              }
              this.devices.assertRoute(row.deviceId, target);
              this.checkAuthorization(principal, request);
              if (!['capture', 'diagnose'].includes(request.kind) && this.sessions.hasPending(row.deviceId))
                throw Error('PENDING_ACTION_REVIEW_REQUIRED');
              const timeout = request.timeoutMs ?? this.limits.defaultTimeoutMs;
              const deadline = new Date(Date.now() + timeout).toISOString();
              this.store.claim(row.id, deadline);
              started = true;
              expiry = setTimeout(() => {
                if (signal.aborted) return;
                this.store.requestStop(row.id, 'RUN_TIMEOUT');
                controller.abort(Error('RUN_TIMEOUT'));
              }, timeout);
              expiry.unref();
              const reported = new Set<string>();
              return withObservationReporter((code, check) => {
                if (reported.has(check)) return;
                reported.add(check);
                this.results.event(row.id, 'run.progress', { name: check, status: code });
              }, () => this.openAndExecute({ ...row, deadlineAt: deadline }, request, job, principal, target, dispatch, signal));
            });
            break;
          } catch (error) {
            if (started || reason(error) !== 'DEVICE_BUSY' || row.queueUntil === null) throw error;
            if (row.queueUntil <= Date.now()) throw Error('QUEUE_TIMEOUT');
            waitedForLock = true;
            await sleep(Math.min(200, row.queueUntil - Date.now()), undefined, { signal });
          }
        }
      }
    } catch (error) {
      const code = reason(error);
      result = failed(signal, code === 'DEVICE_ERROR' ? diagnose(error) : code);
    } finally {
      clearTimeout(expiry);
    }
    // A chat may have collected verified evidence up to the service deadline.
    // Preserve its timeout report even if the expiry timer fired during cleanup.
    const timedOutChat = request.kind === 'chat' && signal.aborted && reason(signal.reason) === 'RUN_TIMEOUT' &&
      result.reason === 'TIME_BUDGET' && result.status === 'needs_review';
    const previewTimeout = result.completedBeforePreview && signal.aborted && reason(signal.reason) === 'RUN_TIMEOUT';
    if (signal.aborted && !timedOutChat && !previewTimeout && result.reason !== 'ACTION_OUTCOME_UNKNOWN') {
      result = { ...result, ...failed(signal, result.reason), cleanupError: result.cleanupError };
    }
    if (!terminal(this.store.head(row.id).status)) {
      this.results.finish(row, result, () => this.submissions.continueChat(row.id, request, principal, job));
    }
  }

  private offlineDiagnosis(row: RunRow, target: Target): Result {
    return {
      status: 'succeeded',
      result: {
        kind: 'diagnose', controllable: false, pendingActions: this.listPendingActions(row.deviceId),
        probes: [{ stage: 'connection', ok: false, error: connectionError(target) }],
      },
    };
  }

  private async openAndExecute(
    row: RunRow, request: RunRequest, job: Job, principal: ServicePrincipal,
    target: Target, dispatch: Dispatch, signal: AbortSignal,
  ): Promise<Result> {
    const activeClaim = this.db.prepare(`
      SELECT deadlineAt FROM service_runs
      WHERE id=? AND status IN ('starting','running') AND cancelRequestedAt IS NULL
    `);
    const check = () => {
      signal.throwIfAborted();
      this.devices.assertRoute(row.deviceId, target);
      this.controls.check(request, principal, target, row.createdAt);
      const claim = activeClaim.get(row.id);
      if (!claim) throw Error('CANCELLED');
      if (claim.deadlineAt && Date.parse(String(claim.deadlineAt)) <= Date.now()) throw Error('RUN_TIMEOUT');
      try {
        this.checkAuthorization(principal, request);
      } catch (error) {
        this.cancelRun(row.id);
        signal.throwIfAborted();
        throw error;
      }
    };
    const guardedDispatch: Dispatch = (kind, perform, verify) => {
      check();
      return dispatch(kind, perform, verify && (() => {
        check();
        return verify();
      }));
    };
    const task = job.task ? await parseTask(job.task, target.platform) : undefined;
    const mode = request.kind === 'agent' && !task ? 'settings' : 'foreground';
    let opened: Awaited<ReturnType<ServiceDrivers['open']>> | undefined;
    let stage = 'session';
    const probes: Record<string, unknown>[] = [{ stage: 'connection', ok: true }];
    let result: Result;
    let cleanupError: string | undefined;
    let reusable = false;
    try {
      check();
      const cached = await this.sessions.takeIdle(row.id, row.deviceId, guardedDispatch,
        request.kind === 'diagnose' ? undefined : this.controls.viewer(request, principal, target));
      opened = cached;
      check();
      if (request.kind === 'diagnose' && this.drivers.toolchain) {
        stage = 'toolchain';
        const information = await this.drivers.toolchain(target, signal);
        probes.push({ stage, ok: true, detail: [information.driver, information.version, information.appium].filter(Boolean).join(' ') });
        stage = 'session';
        check();
      }
      opened ??= await this.drivers.open(target, guardedDispatch, mode, signal,
        request.kind === 'chat' ? conversationTimeLimitMs / 1000 + 30 : undefined);
      if (target.platform === 'android') opened.device.commentOrigin = this.commentOrigins.get(row.deviceId);
      if (!cached) this.sessions.rememberDriverSession(row.id, row.deviceId, opened.owned);
      check();
      probes.push({ stage, ok: true });
      this.store.markRunning(row.id);
      stage = 'observation';
      const device = target.platform === 'android' ? withObservationChecks(opened.device, {
        report: (code, check) => {
          // Direct video input bypasses observations. Fall back to guarded
          // controls until a new capture can verify the device again.
          if (code === 'OBSERVATION_INCOMPLETE') this.touches.screen(row.deviceId, 'NATIVE_TOUCH_UNAVAILABLE');
          reportObservationCheck(code, check);
        },
      }) : opened.device;
      if (request.kind === 'diagnose') {
        const view = target.platform === 'android'
          ? await readObservation(() => diagnosticView(device), signal) : await diagnosticView(device);
        probes.push({ stage, ok: true });
        // The first live tap must not wait for another cold Appium start.
        reusable = !!view.visualFallback;
        this.touches.screen(row.deviceId, view.visualFallback ? 'NATIVE_TOUCH_UNAVAILABLE' : undefined);
        result = { status: 'succeeded', result: {
          kind: 'diagnose', controllable: true, probes, pendingActions: this.listPendingActions(row.deviceId),
          ...(view.visualFallback && { visualFallback: true }),
        } };
      } else {
        // A slow driver startup may have outlasted the frame the user saw.
        // Keep a healthy transport ready for a new gesture, never retry this one.
        this.controls.check(request, principal, target);
        result = await this.execution.execute({
          row, request, job, platform: target.platform, device, signal,
        }, check, task);
        reusable = result.status === 'succeeded' || result.reason === 'STALE_OBSERVATION';
        if (request.input.livePreview && result.status === 'succeeded')
          this.touches.screen(row.deviceId, result.result?.visualFallback ? 'NATIVE_TOUCH_UNAVAILABLE' : undefined);
        if (result.reason && ['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN'].includes(result.reason))
          this.touches.screen(row.deviceId, result.reason);
      }
    } catch (error) {
      const code = reason(error);
      reusable = request.kind !== 'diagnose' && code === 'STALE_OBSERVATION';
      if (['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN'].includes(code))
        this.touches.screen(row.deviceId, code);
      if (request.kind === 'diagnose' && !signal.aborted) {
        const detail = androidVisualCheck(error);
        probes.push({ stage, ok: false, error: code === 'DEVICE_ERROR' ? diagnose(error) : code, ...(detail && { detail }) });
        result = { status: 'succeeded', result: {
          kind: 'diagnose', controllable: false, probes, pendingActions: this.listPendingActions(row.deviceId),
        } };
      } else {
        result = failed(signal, code === 'DEVICE_ERROR' ? diagnose(error) : code);
      }
    } finally {
      if (opened) {
        if (target.platform === 'android') {
          if (opened.device.commentOrigin) this.commentOrigins.set(row.deviceId, opened.device.commentOrigin);
          else this.commentOrigins.delete(row.deviceId);
        }
        try {
          const viewer = reusable && opened.rebind && opened.owned && !signal.aborted &&
            this.controls.viewer(request, principal, target);
          if (viewer) this.sessions.keepIdle(row.id, row.deviceId, opened, viewer);
          else await this.sessions.closeDriverSession(row.id, row.deviceId, opened);
        } catch {
          cleanupError = 'DEVICE_SESSION_CLOSE_FAILED';
        }
      }
    }
    if (cleanupError && request.kind === 'diagnose' && result.result) {
      probes.push({ stage: 'cleanup', ok: false, error: cleanupError });
      result.result.controllable = false;
    }
    return { ...result, cleanupError };
  }
}
