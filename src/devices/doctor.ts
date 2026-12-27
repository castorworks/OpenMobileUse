import { adbPath, hdcToolchain, agentToolchain } from '../host/toolchain.js';
import type { Target } from './types.js';
import { Harmony } from './harmony/driver.js';
import { WebDriver } from './appium/webdriver.js';
import { AppiumError } from './appium/protocol.js';
import { pending, withDevice, type Dispatch } from './session.js';
import { isTransientObservation, reason } from '../execution/observation.js';
import { checkDeviceLock, screenAvailable, observationId, type StepDevice } from '../execution/step-model.js';
import { diagnosticHint } from './diagnostic-hints.js';

export function openDevice(
  target: Target,
  dispatch: Dispatch,
  mode: 'foreground' | 'settings' = 'foreground',
  newCommandTimeoutSeconds?: number,
  waitForIdleTimeoutMs?: number,
) {
  return target.platform === 'harmony'
    ? new Harmony(target.id, dispatch)
    : WebDriver.open(target.platform, target.id, dispatch, mode, { newCommandTimeoutSeconds, waitForIdleTimeoutMs });
}
export function diagnose(error: unknown) {
  const msg = String((error as Error)?.message || '');
  const code = reason(error);
  if (['SENSITIVE_OR_BLOCKED_SCREEN', 'DEVICE_AUTH_REQUIRED', 'DEVICE_LOCKED', 'LOCK_STATE_UNAVAILABLE'].includes(code) ||
      isTransientObservation(code)) return code;
  if (/^APPIUM_[A-Z_]+$/.test(msg)) return msg;
  if (error instanceof AppiumError && error.code === 'invalid session id') return 'APPIUM_SESSION_UNAVAILABLE';
  if (/DEVICE_BUSY/.test(msg)) return 'DEVICE_BUSY';
  if (/port #?\d+ is occupied|EADDRINUSE|address already in use/i.test(msg)) return 'PORT_IN_USE';
  if (/\bdevice offline\b|no devices\/emulators found|\bdevice '[^'\r\n]+' not found/i.test(msg))
    return 'DEVICE_OFFLINE';
  if (/unknown device or simulator UDID|device not found|device is not connected/i.test(msg))
    return 'DEVICE_UNAVAILABLE';
  if (/unauthorized|not authorized|untrusted|not trusted|not paired|pairing/i.test(msg))
    return 'AUTHORIZATION_REQUIRED';
  if (/\blocked\b|passcode|\bunlock/i.test(msg)) return 'DEVICE_LOCKED';
  if (/provision|signing|certificate|development team|code.?sign/i.test(msg))
    return 'WDA_SIGNING_FAILED';
  if (/xcodebuild|WebDriverAgent/i.test(msg)) return 'WDA_SESSION_FAILED';
  if (/fetch failed|ECONNREFUSED/i.test(msg)) return 'APPIUM_UNREACHABLE';
  if (/ENOENT/.test(msg)) return 'TOOL_NOT_FOUND';
  return 'PROBE_FAILED';
}
export function connectionError(target?: Target) {
  if (/unauth/i.test(target?.state ?? '')) return 'AUTHORIZATION_REQUIRED';
  if (target?.state === 'offline') return 'DEVICE_OFFLINE';
  return target?.issue ? diagnose(new Error(target.issue)) : 'DEVICE_UNAVAILABLE';
}
export async function diagnosticView(device: StepDevice) {
  await checkDeviceLock(device);
  const view = await device.snapshot();
  screenAvailable(view);
  return view;
}
export async function doctor(target: Target, runId: string, prepareAppium?: () => Promise<void>) {
  const report = {
    platform: target.platform,
    model: target.model,
    connection: target.connection,
    state: target.state,
    discovered: target.state !== undefined || target.available,
    connected: target.available,
    controllable: false,
    visualFallback: undefined as true | undefined,
    unconfirmed: pending(target),
    bridge:
      target.platform === 'android'
        ? adbPath()
        : target.platform === 'harmony'
          ? hdcToolchain().executable
          : 'xcrun',
    probes: [] as {
      stage: string;
      ok: boolean;
      error?: string;
      detail?: string;
      next?: string;
      durationMs: number;
    }[],
    toolchain: undefined as Awaited<ReturnType<typeof agentToolchain>> | undefined,
    current: undefined as { app: string; page: string; observationId: string } | undefined,
  };
  let stage = 'connection',
    start = performance.now();
  const record = (ok: boolean, error?: string, detail?: string) => {
    report.probes.push({
      stage,
      ok,
      error,
      detail,
      next: error ? diagnosticHint('en', error) : undefined,
      durationMs: Math.round(performance.now() - start),
    });
    start = performance.now();
  };
  if (!target.available) {
    record(false, connectionError(target), target.issue);
    return report;
  }
  record(true);
  try {
    stage = 'toolchain';
    report.toolchain = await agentToolchain(target);
    record(true);
    stage = 'session';
    await withDevice(target, runId, async (dispatch) => {
      if (target.platform !== 'harmony' && prepareAppium) {
        stage = 'appium';
        await prepareAppium();
        record(true);
        stage = 'session';
      }
      const device = await openDevice(target, dispatch);
      record(true);
      try {
        stage = 'observation';
        const v = await diagnosticView(device);
        if (v.visualFallback) report.visualFallback = true;
        report.current = {
          app: v.app,
          page: device.settingsScreen(v).page,
          observationId: observationId(target.platform + ':' + target.id, v),
        };
        record(true);
      } finally {
        const original = stage;
        stage = 'cleanup';
        await device.close();
        stage = original;
      }
      report.controllable = true;
    });
  } catch (e) {
    record(
      false,
      diagnose(e),
      String((e as Error).message)
        .split('\n')[0]
        .replaceAll(target.id, '<device>')
        .slice(0, 320),
    );
  }
  return report;
}
