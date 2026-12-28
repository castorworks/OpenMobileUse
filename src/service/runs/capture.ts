import { randomUUID } from 'node:crypto';
import { observationFailure, reason, reportObservationCheck, withObservationSignal } from '../../execution/observation.js';
import {
  checkDeviceLock, sameBackCapture, screenAvailable, uniqueSelector, type CommandStep, type View,
} from '../../execution/step-model.js';
import { captureView } from '../../perception/capture.js';
import { scanIcons } from '../../perception/iconlens.js';
import { recognitionImage, statusBarFraction } from '../../perception/image/status-bar.js';
import { availableSkills, deviceSkills } from '../../skills/registry.js';
import type { ArtifactStore } from '../../storage/artifact-store.js';
import { ServiceError, type RunData, type RunResult as Result } from '../../storage/run-store.js';
import type { LiveRun } from './contracts.js';

type SavedObservation = { deviceId: string; at: number; expires: number; before: string; view: string };

function controlRef(token: string, index: number) {
  return 'e' + (index + 1) + '-' + token.slice(0, 8);
}

function referenceSelector(view: View, node: View['controls'][number]) {
  // Input steps cannot use card-relative selectors.
  if (node.enabled && !node.secret) return uniqueSelector(view, node, !node.editable);
}

export function resolveControlRef(db: RunData['db'], deviceId: string, token: unknown, step: Record<string, unknown>) {
  if (typeof token !== 'string' || typeof step.ref !== 'string' ||
      (step.action !== 'tap' && step.action !== 'input') ||
      Object.keys(step).some(k => !['action', 'ref'].includes(k) &&
        !(step.action === 'input' && (k === 'text' || k === 'replace'))))
    throw new ServiceError(422, 'INVALID_STEP');
  const saved = requireObservation(db, token, deviceId);
  const view: View & { blockedReason?: string } = JSON.parse(saved.view);
  const index = Number(step.ref.slice(1).split('-')[0]) - 1;
  const node = view.controls[index];
  if (!node || step.ref !== controlRef(token, index) || view.blockedReason ||
      (step.action === 'input' && !node.editable)) throw new ServiceError(422, 'INVALID_CONTROL_REF');
  const selector = referenceSelector(view, node);
  if (!selector) throw new ServiceError(422, 'INVALID_CONTROL_REF');
  const { ref, ...args } = step;
  return { ...args, ...selector };
}

const minimumPreviewMs = 500;
const intermediatePreviewMs = 1_500;
const finalPreviewMs = 5_000;

export function previewSignal(run: LiveRun, deadline = Infinity, final = false) {
  const serviceDeadline = run.row.deadlineAt ? Date.parse(run.row.deadlineAt) : Infinity;
  const reserve = final ? 0 : intermediatePreviewMs;
  const remaining = Math.floor(Math.min(serviceDeadline, deadline) - Date.now() - reserve);
  if (run.signal.aborted || remaining < minimumPreviewMs) return;
  const budget = final ? finalPreviewMs : intermediatePreviewMs;
  return AbortSignal.any([run.signal, AbortSignal.timeout(Math.min(remaining, budget))]);
}

// Submission, acknowledgement and dispatch all validate the token against
// the same device and expiry. Scoped frames never authorize acknowledgements.
export function requireObservation(
  db: RunData['db'], id: string, deviceId: string, after?: number, step?: CommandStep,
): SavedObservation {
  const row = db.prepare('SELECT * FROM service_observations WHERE id = ?').get(id) as
    unknown as SavedObservation | undefined;
  if (!row || id.startsWith('reconcile-') ||
      (id.startsWith('gesture-') && step?.kind !== 'tap' && step?.kind !== 'swipe') ||
      (id.startsWith('back-') && (step?.kind !== 'back' || step.selector)) ||
      row.deviceId !== deviceId || row.expires <= Date.now() ||
      (after !== undefined && row.at <= after)) {
    const check = !row ? 'SAVED_OBSERVATION_MISSING'
      : row.deviceId !== deviceId ? 'SAVED_OBSERVATION_DEVICE_CHANGED'
      : row.expires <= Date.now() ? 'SAVED_OBSERVATION_EXPIRED'
      : after !== undefined && row.at <= after ? 'SAVED_OBSERVATION_BEFORE_ACTION'
      : 'SAVED_OBSERVATION_SCOPE';
    reportObservationCheck('STALE_OBSERVATION', check);
    throw new ServiceError(409, 'STALE_OBSERVATION');
  }
  return row;
}

export class RunCaptures {
  constructor(
    private readonly db: RunData['db'],
    private readonly artifacts: ArtifactStore,
    private readonly observationTtlMs: number,
    private readonly reconcile: (run: LiveRun, evidence: string, observedAt: number) => void,
    private readonly screen?: (deviceId: string, blocked?: string, visualFallback?: boolean) => void,
  ) {}

  requireForStep(id: string, deviceId: string, step: CommandStep) {
    return requireObservation(this.db, id, deviceId, undefined, step);
  }

  invalidate(id: string, deviceId: string) {
    this.db.prepare('DELETE FROM service_observations WHERE id=? AND deviceId=?').run(id, deviceId);
  }

  async frameResult(run: LiveRun, initialView?: View, onView?: (view: View) => void, deadline?: number) {
    const signal = previewSignal(run, deadline, true);
    if (!signal) {
      if (!run.signal.aborted) reportObservationCheck('skipped', 'PREVIEW_DEADLINE_NEAR');
      return {};
    }
    try {
      const capture = await withObservationSignal(signal, () => this.capture({ ...run, signal }, initialView, onView));
      return { frame: capture.result };
    } catch (error) {
      if (!signal.aborted) {
        reportObservationCheck(reason(error), 'PREVIEW_CAPTURE_FAILED');
        return { captureError: reason(error) };
      }
      if (run.signal.aborted && reason(run.signal.reason) === 'CANCELLED') return {};
      reportObservationCheck('OBSERVATION_TIMEOUT', 'PREVIEW_CAPTURE_TIMEOUT');
      return { captureError: 'OBSERVATION_TIMEOUT' };
    }
  }

  async capture(run: LiveRun, initialView?: View, onView?: (view: View) => void): Promise<Result> {
    const { row, request, device, signal, platform } = run;
    signal.throwIfAborted();
    const captured = await captureView(device, row.deviceId, initialView, signal, platform === 'android' && !onView);
    signal.throwIfAborted();
    const { metadata, view, before, image, layout, readOnlyFrame } = captured;
    onView?.(view);
    let blockedReason: string | undefined;
    const skills = deviceSkills(device);
    const screenState = await skills.getLockState?.();
    try {
      if (screenState?.lock === 'authentication')
        throw observationFailure('DEVICE_AUTH_REQUIRED', 'SCREEN_LOCK_AUTHENTICATION');
      if (screenState?.lock === 'swipe' && view.controls.some(c => c.secret || c.editable))
        throw observationFailure('DEVICE_AUTH_REQUIRED', 'LOCK_SCREEN_EDITOR');
      if (screenState?.lock === 'swipe' && view.controls.some(c => /Alert|Dialog|Sheet/.test(c.role)))
        throw observationFailure('SENSITIVE_OR_BLOCKED_SCREEN', 'LOCK_SCREEN_DIALOG');
      await checkDeviceLock(device, screenState);
      screenAvailable(view);
    } catch (error) {
      blockedReason = reason(error);
      if (readOnlyFrame) {
        this.screen?.(row.deviceId, blockedReason);
        throw error;
      }
    }
    signal.throwIfAborted();
    this.screen?.(row.deviceId, blockedReason, !!view.visualFallback);
    const stable = !metadata.controlsChangedDuringCapture;
    let detection;
    if (request.input.includeIcons === true) {
      if (blockedReason || !stable) detection = { iconStatus: 'skipped', icons: [] };
      else {
        const scan = await scanIcons(await recognitionImage(before, image), signal);
        const top = statusBarFraction(before);
        detection = { ...scan, icons: scan.icons.filter(icon => icon.y >= top) };
      }
    }
    const token = stable ? randomUUID() : undefined;
    const gestureToken = !stable && !readOnlyFrame && platform === 'android' ? 'gesture-' + randomUUID() : undefined;
    const backToken = !stable && !readOnlyFrame && !blockedReason &&
      (platform === 'android' || platform === 'harmony') && sameBackCapture(before, view)
      ? 'back-' + randomUUID() : undefined;
    const reconcile = !readOnlyFrame && request.kind === 'capture' && request.input.reconcilePendingActions === true &&
      before.windowIdentity === view.windowIdentity;
    const evidence = token ?? gestureToken ?? backToken ?? (reconcile ? 'reconcile-' + randomUUID() : undefined);
    const stripLayout = (observed: View) => JSON.stringify({
      ...observed, layout: undefined, commentOrigin: device.commentOrigin, blockedReason,
    });
    const observedAt = Date.parse(metadata.observedAt);
    const expires = observedAt + this.observationTtlMs;
    await this.artifacts.save(row.id, 'screenshot', 'image/png', image, {
      observationId: token, observedAt: metadata.observedAt,
    }, evidence ? () => {
      const insert = this.db.prepare('INSERT INTO service_observations(id,deviceId,at,expires,before,view) VALUES(?,?,?,?,?,?)');
      const values = [row.deviceId, observedAt, expires, stripLayout(before), stripLayout(view)];
      insert.run(evidence, ...values);
      if (backToken && backToken !== evidence) insert.run(backToken, ...values);
    } : undefined);
    if (reconcile && evidence && expires > Date.now()) {
      signal.throwIfAborted();
      // Capture verified the same foreground window and geometry around the screenshot.
      this.reconcile(run, evidence, observedAt);
    }
    if (request.input.includeLayout === true) {
      const xml = typeof layout === 'string';
      await this.artifacts.save(row.id, 'layout', xml ? 'application/xml' : 'application/json',
        xml ? layout : JSON.stringify(layout ?? null), { observedAt: metadata.observedAt });
    }
    const refToken = request.input.includeRefs === true && !blockedReason ? token : undefined;
    const controls = view.controls.map((control, index) => {
      const target = refToken ? referenceSelector(view, control) : undefined;
      const selector = control.card && !control.secret ? uniqueSelector(view, control) : undefined;
      return {
        ref: target && refToken ? controlRef(refToken, index) : undefined,
        id: control.secret ? undefined : control.id, role: control.role,
        labels: control.secret ? [] : control.labels, bounds: control.bounds,
        enabled: control.enabled, editable: control.editable && !control.secret,
        focused: control.focused, secret: control.secret, clickable: control.clickable,
        checked: control.secret ? undefined : control.checked,
        value: control.secret ? undefined : control.value, navigation: control.navigation,
        cardSelector: selector?.within ? selector : undefined,
      };
    });
    return {
      status: 'succeeded',
      result: {
        kind: 'capture', observedAt: metadata.observedAt, stable, blockedReason, screenState,
        ...detection,
        ...(view.visualFallback && { visualFallback: true }),
        availableSkills: availableSkills(skills),
        observationId: token, gestureObservationId: gestureToken, backObservationId: backToken,
        width: metadata.width, height: metadata.height, rotation: metadata.rotation,
        actionWidth: metadata.actionWidth, actionHeight: metadata.actionHeight, app: metadata.app, controls,
      },
    };
  }
}
