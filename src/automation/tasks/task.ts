import type { Progress } from '../runner.js';
import { executeStep } from '../../execution/executor.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentTurn } from '../../ai/loop/turn.js';
import { locatePoint, type LocatorOptions } from '../../ai/tools/locate.js';
import { tool } from '../../ai/tools/definitions.js';
import { observationTools, taskInstructions } from '../../ai/agent/prompts.js';
import type { Decide, Tool } from '../../ai/loop/protocol.js';
import { compileStep } from '../../execution/steps.js';
import { object } from '../../shared/validation.js';
import { isTargetUnavailable, isTransientObservation, readObservation, reason, withObservationChecks } from '../../execution/observation.js';
import { sameVerifiedVisualWindow, screenshotSize } from '../../perception/capture.js';
import {
  isAppIdentifier,
  matchingControls,
  observationId,
  resolveControl,
  screenAvailable,
  type CommandStep,
  type Point,
  type Selector,
  type StepDevice,
  type View,
} from '../../execution/step-model.js';
import type { Platform } from '../../devices/types.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { isWechatRoute, runWechatRoute, wechatPackage, type WechatRoute } from './wechat-route.js';

type Action = { name: string; app: string; step: CommandStep | { kind: 'wechatRoute'; route: WechatRoute }; visual: boolean };
type Check = {
  name: string;
  app: string;
  afterAction: string;
} & ({
  route: WechatRoute;
  foreground?: never;
  afterOutcome?: never;
} | {
  route?: never;
  foreground: true;
  window?: string;
  afterOutcome?: never;
} | {
  route?: never;
  foreground?: never;
  selector: Selector;
  state: 'visible' | 'hidden';
  afterOutcome?: 'WAIT_TIMEOUT';
});
const activityName = /^\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
export interface Task {
  id: string;
  goal: string;
  apps: string[];
  actions: Action[];
  checks: Check[];
  limits: { turns: number; ms: number };
}
const validName = (s: unknown): s is string =>
  typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(s);
function fields(v: unknown, keys: string[]): v is Record<string, unknown> {
  return object(v) && Object.keys(v).every((x) => keys.includes(x));
}
function limit(v: unknown, fallback: number, max: number) {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new Error('INVALID_TASK_BUDGET');
  return v;
}
export async function parseTask(v: unknown, platform: Platform): Promise<Task> {
  if (
    !fields(v, ['schemaVersion', 'id', 'goal', 'apps', 'actions', 'checkpoints', 'limits']) ||
    v.schemaVersion !== 1 ||
    !validName(v.id) ||
    !v.id.trim() ||
    typeof v.goal !== 'string' ||
    !v.goal.trim() ||
    v.goal.length > 4000 ||
    !Array.isArray(v.apps) ||
    !v.apps.length ||
    !v.apps.every(isAppIdentifier) ||
    !Array.isArray(v.actions) ||
    !v.actions.length ||
    v.actions.length > 64 ||
    !Array.isArray(v.checkpoints) ||
    !v.checkpoints.length ||
    v.checkpoints.length > 64
  )
    throw new Error('INVALID_TASK');
  const apps: string[] = v.apps,
    actions: Action[] = [],
    checks: Check[] = [];
  if (v.id === bluetoothDefinition.id) throw new Error('RESERVED_TASK_ID');
  for (const a of v.actions) {
    if (
      !fields(a, ['name', 'app', 'step', 'visual', 'route']) ||
      !validName(a.name) ||
      !apps.includes(String(a.app)) ||
      typeof a.app !== 'string' ||
      actions.some((x) => x.name === a.name) ||
      (a.visual !== undefined && typeof a.visual !== 'boolean')
    )
      throw new Error('INVALID_TASK_ACTION');
    if ('route' in a) {
      if (platform !== 'android' || a.app !== wechatPackage || !isWechatRoute(a.route) || 'step' in a || 'visual' in a)
        throw Error('INVALID_TASK_ACTION');
      actions.push({ name: a.name, app: a.app, step: { kind: 'wechatRoute', route: a.route }, visual: false });
      continue;
    }
    const { step, observation } = await compileStep(a.step, platform);
    if (observation || (a.visual && !(step.kind === 'tap' && 'selector' in step)))
      throw new Error('INVALID_TASK_ACTION');
    if (
      (step.kind === 'launch' || step.kind === 'switchApp') &&
      !apps.includes(step.app === 'settings' ? bluetoothDefinition.apps[platform] : step.app)
    )
      throw new Error('TARGET_OUT_OF_SCOPE');
    actions.push({ name: a.name, app: a.app, step, visual: a.visual === true });
  }
  for (const c of v.checkpoints) {
    if (
      !fields(c, ['name', 'app', 'target', 'state', 'afterAction', 'afterOutcome', 'foreground', 'window', 'route']) ||
      !validName(c.name) ||
      checks.some((x) => x.name === c.name) ||
      typeof c.app !== 'string' ||
      !apps.includes(c.app)
    )
      throw new Error('INVALID_CHECKPOINT');
    const action = actions.find(a => a.name === c.afterAction);
    if (!action) throw Error('INVALID_CHECKPOINT');
    if ('route' in c || action.step.kind === 'wechatRoute') {
      if (action.step.kind !== 'wechatRoute' || action.app !== c.app || c.route !== action.step.route ||
          !fields(c, ['name', 'app', 'afterAction', 'route']) || checks.some(check => check.route === c.route))
        throw Error('INVALID_CHECKPOINT');
      checks.push({ name: c.name, app: c.app, afterAction: action.name, route: action.step.route });
      continue;
    }
    if ('foreground' in c) {
      const { step } = action;
      if (c.foreground !== true || 'target' in c || 'state' in c || 'afterOutcome' in c ||
          (step.kind !== 'launch' && step.kind !== 'switchApp') ||
          c.app !== (step.app === 'settings' ? bluetoothDefinition.apps[platform] : step.app) ||
          ('window' in c && (platform !== 'android' || typeof c.window !== 'string' ||
            c.window.length > 255 || !activityName.test(c.window))))
        throw Error('INVALID_CHECKPOINT');
      checks.push({ name: c.name, app: c.app, afterAction: action.name, foreground: true,
        ...(typeof c.window === 'string' && { window: c.window }) });
      continue;
    }
    if ('window' in c || !fields(c.target, ['id', 'role', 'label'])) throw Error('INVALID_CHECKPOINT');
    const { step } = await compileStep(
      { ...c.target, action: 'waitFor', state: c.state ?? 'visible' },
      platform,
    );
    if (step.kind !== 'waitFor') throw new Error('INVALID_CHECKPOINT');
    // Timeout probes are opt-in. Only accept an actual wait timeout followed
    // by two independent observations of the opposite state on that selector.
    if (c.afterOutcome !== undefined) {
      if (c.afterOutcome !== 'WAIT_TIMEOUT' || action.app !== c.app || action.step.kind !== 'waitFor' ||
          action.step.state === step.state || JSON.stringify(action.step.selector) !== JSON.stringify(step.selector))
        throw Error('INVALID_CHECKPOINT');
    }
    checks.push({
      name: c.name,
      app: c.app,
      selector: step.selector,
      state: step.state,
      afterAction: action.name,
      ...(c.afterOutcome === 'WAIT_TIMEOUT' && { afterOutcome: 'WAIT_TIMEOUT' as const }),
    });
  }
  // A restricted WeChat route must never offer the model a generic Back,
  // an arbitrary tap, a chat selector or an image request as an alternative.
  if (actions.some(a => a.step.kind === 'wechatRoute')) {
    for (const a of actions) {
      if (a.visual || (a.app === wechatPackage && a.step.kind !== 'wechatRoute' &&
          a.step.kind !== 'launch' && a.step.kind !== 'switchApp')) throw Error('INVALID_TASK_ACTION');
      if (a.step.kind === 'wechatRoute' && !checks.some(c => c.route && c.afterAction === a.name))
        throw Error('INVALID_CHECKPOINT');
    }
  }
  const limits = v.limits ?? {};
  if (!fields(limits, ['turns', 'ms'])) throw new Error('INVALID_TASK_BUDGET');
  return {
    id: v.id,
    goal: v.goal,
    apps,
    actions,
    checks,
    limits: { turns: limit(limits.turns, 20, 100), ms: limit(limits.ms, 120000, 600000) },
  };
}
function scope(task: Task, view: View) {
  screenAvailable(view);
  if (!task.apps.includes(view.app)) throw new Error('APP_OUT_OF_SCOPE');
}
function applicable(a: Action, v: View) {
  if (a.app !== v.app) return false;
  const s = a.step;
  if ('selector' in s && s.selector && s.kind !== 'waitFor') {
    try {
      resolveControl(v, s.selector, s.kind === 'input');
    } catch {
      return false;
    }
  }
  return true;
}
function reached(c: Check, v: View) {
  if (v.app !== c.app || c.route) return false;
  if (c.foreground) {
    const full = (name: string) => name.startsWith('.') ? c.app + name : name;
    return typeof v.window === 'string' && !!v.window.trim() && (!c.window || full(v.window) === full(c.window));
  }
  if (v.visualFallback) return false;
  const count = matchingControls(v, c.selector).length;
  return c.state === 'visible' ? count === 1 : count === 0;
}

function confirmed(c: Check, first: View, fresh: View) {
  if (!reached(c, first) || !reached(c, fresh)) return false;
  if (!c.foreground) return true;
  if (first.visualFallback || fresh.visualFallback) return sameVerifiedVisualWindow(first, fresh);
  return first.window === fresh.window && first.windowIdentity === fresh.windowIdentity &&
    Number.isSafeInteger(first.width) && first.width > 0 && first.width === fresh.width &&
    Number.isSafeInteger(first.height) && first.height > 0 && first.height === fresh.height &&
    Number.isFinite(first.rotation) && first.rotation === fresh.rotation;
}
async function crop(device: StepDevice, task: Task, v: View, selector: Selector, identity: string) {
  const b = resolveControl(v, selector, false).bounds;
  const raw = await device.screenshot(),
    after = await device.snapshot();
  scope(task, after);
  if (after.windowIdentity !== v.windowIdentity || observationId(identity, after) !== observationId(identity, v))
    throw new Error('STALE_OBSERVATION');
  const { default: sharp } = await import('sharp');
  const { width, height } = screenshotSize(raw, v);
  const png = sharp(raw, { limitInputPixels: 32000000 });
  const left = Math.max(0, Math.ceil((b.x * width) / v.width)),
    top = Math.max(0, Math.ceil((b.y * height) / v.height));
  const right = Math.min(width, Math.floor(((b.x + b.width) * width) / v.width)),
    bottom = Math.min(height, Math.floor(((b.y + b.height) * height) / v.height));
  if (right <= left || bottom <= top) throw new Error('ELEMENT_OUTSIDE_SCREEN');
  const { data, info } = await png
    .extract({ left, top, width: right - left, height: bottom - top })
    .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true })
    .catch(() => {
      throw Error('INVALID_PNG');
    });
  if (data.length > 1_000_000) throw new Error('IMAGE_BUDGET');
  return {
    windowIdentity: v.windowIdentity,
    png: data,
    cropWidth: info.width,
    cropHeight: info.height,
    left,
    top,
    right,
    bottom,
    width,
    height,
  };
}
type Crop = Awaited<ReturnType<typeof crop>>;

// The accessibility tree may describe only the canvas, not what it currently
// displays. Compare the exact rendered crop shown to the model, ignoring any
// unrelated pixels elsewhere on the screen.
function sameCrop(before: Crop, current: Crop) {
  return before.windowIdentity === current.windowIdentity &&
    before.width === current.width && before.height === current.height &&
    before.left === current.left && before.top === current.top &&
    before.right === current.right && before.bottom === current.bottom &&
    before.png.equals(current.png);
}

export async function runTask(
  device: StepDevice,
  identity: string,
  task: Task,
  decide: Decide,
  vision: boolean,
  signal: AbortSignal,
  progress?: Progress,
  locatorOptions?: LocatorOptions,
) {
  const started = Date.now(),
    deadline = started + task.limits.ms;
  const time = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('TIME_BUDGET');
  };
  const turn = new AgentTurn(decide, deadline, time);
  let locator = vision && locatorOptions?.locator ? locatorOptions : undefined;
  const actions: { observationId: string; tool: string; action?: string; outcome: string }[] = [],
    evidence: { name: string; observationId: string; afterOutcome?: 'WAIT_TIMEOUT'; foreground?: true; app?: string;
      window?: string; route?: WechatRoute }[] = [];
  let lastAction = '',
    lastTimedOut = false,
    lastStall = '',
    stalledAt = '',
    waitingAt = '',
    lastDispatch = '',
    image: Crop | undefined,
    imageToken = '',
    imageAction = '',
    sourceCall = '';
  const result = (status: 'succeeded' | 'failed', reason?: string) => ({
    status,
    reason,
    decisions: turn.decisions,
    modelCalls: turn.modelCalls,
    actions,
    evidence,
    durationMs: Date.now() - started,
    missing: task.checks.slice(evidence.length).map((c) => c.name),
  });
  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(task.limits.ms)]);
  const follows = (check: Check) => lastAction === check.afterAction &&
    lastTimedOut === (check.afterOutcome === 'WAIT_TIMEOUT');
  const observations = withObservationChecks(device, { signal: boundedSignal });
  const read = async () => {
    time();
    const v = await readObservation(() => observations.snapshot(), boundedSignal);
    scope(task, v);
    time();
    return v;
  };
  try {
    while (true) {
      const v = await read(),
        token = observationId(identity, v);
      const check = task.checks[evidence.length];
      if (follows(check) && reached(check, v)) {
        const fresh = await read();
        if (confirmed(check, v, fresh)) {
          // Consecutive assertions about the same page can share the two
          // independent reads. Stop at the first missing or later condition.
          const verifiedId = observationId(identity, fresh);
          for (let index = evidence.length; index < task.checks.length; index++) {
            const expected = task.checks[index];
            if (!follows(expected) || !confirmed(expected, v, fresh)) break;
            time();
            progress?.({ kind: 'evidence', name: expected.name });
            evidence.push({ name: expected.name, observationId: verifiedId,
              ...(expected.foreground && { foreground: true as const, app: expected.app, window: expected.window }),
              ...(expected.afterOutcome && { afterOutcome: expected.afterOutcome }) });
          }
          if (evidence.length === task.checks.length) return result('succeeded');
          stalledAt = waitingAt = lastStall = '';
          continue;
        }
      }
      // A transition can finish during the last wait. Always verify the new
      // screen first. Give a pending checkpoint one extra local poll without
      // spending another decision or repeating the action.
      if (check.afterOutcome && follows(check)) return result('failed', 'WAIT_OUTCOME_UNVERIFIED');
      if (waitingAt === token && follows(check) && deadline - Date.now() > 400) {
        waitingAt = '';
        await sleep(200, undefined, { signal: boundedSignal });
        continue;
      }
      waitingAt = '';
      if (stalledAt === token) return result('failed', 'NO_PROGRESS');
      stalledAt = '';
      if (turn.decisions >= task.limits.turns) return result('failed', 'DECISION_BUDGET');
      const permitted = task.actions.filter(a => applicable(a, v) &&
        (a.step.kind !== 'wechatRoute' || (check.route && a.name === check.afterAction)) &&
        (!check.route || v.app !== check.app || a.name === check.afterAction) &&
        (!check.afterOutcome || check.app !== v.app || a.name === check.afterAction));
      const choices = permitted.filter((a) => !a.visual).map((a) => a.name);
      const regions = vision ? permitted.filter((a) => a.visual).map((a) => a.name) : [];
      if (imageToken !== token || !regions.includes(imageAction)) {
        image = undefined;
        imageAction = '';
      }
      const tools: Tool[] = observationTools(token);
      if (choices.length)
        tools.push(
          tool(token, 'act', 'Run one listed action with its host-defined arguments.', { action: choices }),
        );
      if (regions.length)
        tools.push(
          tool(token, 'request_view', 'Request the selected control’s crop for the next decision. No tap occurs.', { action: regions }),
        );
      // Ground only the approved crop, after request_view has been committed.
      // Never send selectors, goal text or the whole screen to the locator.
      // The suggestion goes with this image only and cannot dispatch a tap.
      let suggestedPoint: Point | undefined;
      const previous = actions.at(-1);
      if (image && locator && previous?.tool === 'request_view' && previous.outcome === 'observed') {
        const description = imageAction.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').trim();
        try {
          suggestedPoint = await locatePoint(turn, description, image.png, [], locator);
        } catch (error) {
          time();
          const code = reason(error);
          if (!code.startsWith('MODEL_') && code !== 'CONTEXT_BUDGET') throw error;
          locator = undefined;
        }
        if (observationId(identity, await read()) !== token) {
          image = undefined;
          continue;
        }
      }
      if (image) {
        const instruction = 'Tap inside this action’s crop. x increases right and y down, each from 0 to 1.' +
          (suggestedPoint ? ' Verify suggestedPoint against the crop before using it.' : '');
        const t = tool(token, 'tap_visual', instruction, {
          action: [imageAction],
        });
        for (const k of ['x', 'y']) {
          t.function.parameters.required.push(k);
          t.function.parameters.properties[k] = { type: 'number', minimum: 0, maximum: 1 };
        }
        tools.push(t);
      }
      const obs = {
        observationId: token,
        app: v.app,
        actions: choices,
        visualActions: regions,
        completed: evidence.map((x) => x.name),
        remaining: task.checks.slice(evidence.length).map((c) => c.name),
        nextCheckpoint: { afterAction: check.afterAction, ...(check.route ? { route: check.route }
          : check.foreground ? { foreground: true } : { state: check.state }),
          ...(check.afterOutcome && { afterOutcome: check.afterOutcome }) },
        lastAction: lastAction || undefined,
        lastOutcome: actions.at(-1)?.outcome,
      };
      // The caller supplies goal. Include it once in the latest user message,
      // outside the system policy and the repeated observation history.
      const decision = await turn.next({
        instructions: taskInstructions(tools),
        input: { goal: task.goal, ...obs },
        historyInput: obs,
        tools,
        image: image && {
          url: 'data:image/png;base64,' + image.png.toString('base64'), width: image.cropWidth, height: image.cropHeight,
          text: JSON.stringify({
            source: 'request_view', sourceCall, observationId: token, action: imageAction,
            coordinates: 'normalized in crop', width: image.cropWidth, height: image.cropHeight,
            suggestedPoint,
          }),
        },
      });
      const { name, args } = decision;
      let outcome = decision.rejected ?? '';
      const a = permitted.find((x) => x.name === args.action);
      const entry = { observationId: token, tool: name, action: a?.name, outcome: 'pending' };
      actions.push(entry);
      const current = await read();
      if (!outcome && name === 'act' && a?.step.kind === 'wechatRoute' && a.name === check.afterAction &&
          check.route === a.step.route) {
        const previous = task.actions.find(action => action.name === lastAction);
        const switched = !!previous && previous.app !== wechatPackage &&
          (previous.step.kind === 'launch' || previous.step.kind === 'switchApp') && previous.step.app === wechatPackage;
        const verified = await runWechatRoute(observations, identity, check.route, v, current, switched, read, boundedSignal);
        time();
        entry.outcome = verified.action;
        progress?.({ kind: 'action', name: a.name, status: entry.outcome });
        decision.commit({ outcome: entry.outcome });
        evidence.push({ name: check.name, observationId: observationId(identity, verified.view), route: check.route,
          app: check.app, window: verified.view.window });
        progress?.({ kind: 'evidence', name: check.name });
        if (evidence.length === task.checks.length) return result('succeeded');
        lastAction = a.name;
        lastTimedOut = false;
        stalledAt = waitingAt = lastStall = '';
        continue;
      }
      // A named app launch never uses screen coordinates. Only allow changing
      // pixels between independently protected reads of the same idle window.
      // All other actions, including every visual tap, retain the full token.
      const launch = name === 'act' && (a?.step.kind === 'launch' || a?.step.kind === 'switchApp');
      const matchesPlan = (fresh: View) => launch && (v.visualFallback || fresh.visualFallback)
        ? sameVerifiedVisualWindow(v, fresh)
        : observationId(identity, fresh) === token;
      if (!matchesPlan(current)) outcome = 'STALE_OBSERVATION';
      if (!outcome) {
        if (name === 'stop_task') {
          entry.outcome = 'MODEL_STOPPED';
          return result('failed', entry.outcome);
        }
        if (name === 'finish') outcome = 'MISSING_CHECKPOINTS';
        if (name === 'wait') {
          waitingAt = token;
          await sleep(200, undefined, { signal: boundedSignal });
        }
        if (name === 'request_view' && a?.step.kind === 'tap' && 'selector' in a.step) {
          const selector = a.step.selector;
          image = undefined;
          try {
            image = await readObservation(
              () => crop(observations, task, current, selector, identity),
              boundedSignal,
            );
            imageToken = token;
            imageAction = a.name;
            sourceCall = decision.callId ?? '';
          } catch (error) {
            const code = reason(error);
            if (!isTransientObservation(code) && !isTargetUnavailable(code) && code !== 'IMAGE_BUDGET')
              throw error;
            outcome = code;
          }
        }
        if (a && a.step.kind !== 'wechatRoute' && (name === 'act' || name === 'tap_visual')) {
          let step = a.step;
          if (name === 'tap_visual' && image) {
            step = {
              kind: 'tap',
              point: {
                x: (image.left + args.x * (image.right - image.left - 1)) / (image.width - 1),
                y: (image.top + args.y * (image.bottom - image.top - 1)) / (image.height - 1),
              },
            };
          }
          time();
          const signature = JSON.stringify([launch && v.visualFallback ? v.windowIdentity : token, step, evidence.length]);
          if (step.kind !== 'waitFor' && signature === lastDispatch) outcome = 'NO_PROGRESS';
          else {
            try {
              if (name === 'tap_visual') {
                if (!image || a.step.kind !== 'tap' || !('selector' in a.step)) throw Error('STALE_OBSERVATION');
                const selector = a.step.selector;
                const fresh = await readObservation(
                  () => crop(observations, task, current, selector, identity), boundedSignal, [],
                );
                if (!sameCrop(image, fresh)) throw Error('STALE_OBSERVATION');
                time();
              }
              // waitFor owns its shorter polling deadline. All other actions
              // need the same checked read as planning, before dispatch only.
              const validate = (view: View) => {
                scope(task, view);
                if (view.app !== a.app || (name === 'tap_visual' && view.windowIdentity !== image?.windowIdentity))
                  throw Error('STALE_OBSERVATION');
              };
              if (launch) {
                const target = task.checks.find(c => c.foreground && c.afterAction === a.name)?.app ??
                  ((step.kind === 'launch' || step.kind === 'switchApp') && step.app === wechatPackage &&
                    task.checks.some(c => c.route === 'wechatHome') ? wechatPackage : undefined);
                const receipt = await executeStep(observations, identity, step, view => {
                  validate(view);
                  if (!matchesPlan(view) || (view.visualFallback && !sameVerifiedVisualWindow(current, view)))
                    throw Error('STALE_OBSERVATION');
                }, boundedSignal, {
                  launch: app => {
                    if (!task.apps.includes(app) || (target && target !== app)) throw Error('TARGET_OUT_OF_SCOPE');
                  },
                });
                if (target && (!('targetApp' in receipt) || receipt.targetApp !== target ||
                    receipt.foregroundApp !== target || !receipt.foregroundVerified))
                  throw Error('APP_NOT_FOREGROUND');
              } else {
                await executeStep(step.kind === 'waitFor' ? device : observations, identity, step, token, boundedSignal, validate);
              }
              lastAction = a.name;
              lastTimedOut = false;
              if (check.afterOutcome && a.name === check.afterAction) {
                entry.outcome = 'UNEXPECTED_WAIT_RESULT';
                progress?.({ kind: 'action', name: a.name, status: entry.outcome });
                return result('failed', entry.outcome);
              }
              if (step.kind !== 'waitFor') lastDispatch = signature;
              outcome = 'dispatched';
            } catch (error) {
              const code = reason(error);
              const canReplan =
                isTargetUnavailable(code) ||
                isTransientObservation(code) ||
                (step.kind === 'waitFor' && code === 'WAIT_TIMEOUT') ||
                ((step.kind === 'launch' || step.kind === 'switchApp') &&
                  ['APP_NOT_INSTALLED', 'APP_NOT_LAUNCHABLE', 'APP_LAUNCH_REJECTED', 'AMBIGUOUS_APP_ENTRY'].includes(code));
              if (!canReplan) throw error;
              lastTimedOut = code === 'WAIT_TIMEOUT' && check.afterOutcome === code && a.name === check.afterAction;
              lastAction = lastTimedOut ? a.name : '';
              outcome = code;
            }
          }
          image = undefined;
        }
      }
      const status = outcome || 'observed';
      entry.outcome = status;
      progress?.({ kind: 'action', name: a?.name || name, status });
      decision.commit({ outcome: status });
      const stall = JSON.stringify([token, name, a?.name, status, evidence.length]);
      if (stall === lastStall) stalledAt = token;
      lastStall = stall;
    }
  } catch (e) {
    const code =
      reason(e) === 'ACTION_OUTCOME_UNKNOWN'
        ? 'ACTION_OUTCOME_UNKNOWN'
        : signal.aborted
          ? 'CANCELLED'
          : boundedSignal.aborted || Date.now() >= deadline
            ? 'TIME_BUDGET'
            : reason(e);
    const last = actions.at(-1);
    if (last?.outcome === 'pending') last.outcome = code;
    return result('failed', code);
  }
}
