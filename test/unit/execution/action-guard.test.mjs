import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import { executeRound } from '../../../dist/automation/runner.js';
import { ActionExecutor, executeStep as dispatchStep } from '../../../dist/execution/executor.js';
import { diagnose, diagnosticView } from '../../../dist/devices/doctor.js';
import { checkDeviceLock } from '../../../dist/execution/step-model.js';
import { withObservationChecks } from '../../../dist/execution/observation.js';
import { compileStep, executeStep, observationId } from '../../../dist/execution/steps.js';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';

const clear = { app: 'example.editor', window: 'main', width: 100, height: 100, rotation: 0, controls: [] };
const locked = { ...clear, app: 'com.ohos.sceneboard', controls: [{ id: 'ScreenLockRootComponent' }] };
const blocked = { ...clear, controls: [{ id: 'pin', secret: true }] };
const signal = new AbortController().signal;
const tap = { action: 'tap', x: 0.4, y: 0.2 };
function phone(view) {
  const writes = [];
  const send = async () => { writes.push(true); };
  return { snapshot: async () => view, writes, perform: send, launch: send, back: send, goHome: send, move: send };
}

test('Android tasks back off on incomplete visual checks and dispatch only after a verified read', async t => {
  const device = phone(clear), delays = [], checks = [];
  let reads = 0;
  device.snapshot = async () => {
    if (++reads <= 9) throw Error('OBSERVATION_INCOMPLETE: ANDROID_VISUAL_EDITOR_INFO_MISSING');
    return clear;
  };
  t.mock.method(timers, 'setTimeout', async delay => {
    delays.push(delay);
    assert.deepEqual(device.writes, []);
  });
  const observed = withObservationChecks(device, { signal, report: (code, check) => checks.push([code, check]) });
  await dispatchStep(observed, 'android:phone', compileStep(tap, 'android').step, undefined, signal);
  assert.deepEqual(delays, [200, 400, 800, 1600, 3200, 6400, 12_800, 15_000, 15_000]);
  assert.equal(checks.length, 9);
  assert.deepEqual(checks[0], ['OBSERVATION_INCOMPLETE', 'ANDROID_VISUAL_EDITOR_INFO_MISSING']);
  assert.deepEqual(device.writes, [true]);
});

test('Android visual retries stop at protected evidence or cancellation', async t => {
  const device = phone(clear);
  const incomplete = new Error('OBSERVATION_INCOMPLETE: ANDROID_VISUAL_EDITOR_INFO_MISSING');
  const protectedScreen = new Error('SENSITIVE_OR_BLOCKED_SCREEN: ANDROID_VISUAL_EDITOR_PASSWORD');
  const controller = new AbortController();
  const cancelled = new Error('CANCELLED');
  let reads = 0, delays = 0;
  device.snapshot = async () => { throw ++reads === 2 ? protectedScreen : incomplete; };
  const delay = t.mock.method(timers, 'setTimeout', async () => { delays++; });
  const observed = withObservationChecks(device, { signal: controller.signal });
  await assert.rejects(observed.snapshot(), protectedScreen);
  assert.equal(delays, 1);
  assert.equal(diagnose(protectedScreen), 'SENSITIVE_OR_BLOCKED_SCREEN');

  delay.mock.mockImplementationOnce(async () => controller.abort(cancelled));
  await assert.rejects(observed.snapshot(), cancelled);
  assert.equal(reads, 3);
});

for (const [view, reason] of [[locked, 'DEVICE_LOCKED'], [blocked, 'SENSITIVE_OR_BLOCKED_SCREEN']]) {
  test(reason + ' blocks single actions with and without an observation', async () => {
    const identity = 'harmony:phone';
    const device = phone(view);
    for (const step of [
      tap, { ...tap, observation: observationId(identity, view) },
      { action: 'tap', id: view.controls[0].id }, { action: 'input', text: 'x' },
      { action: 'swipe', fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2 },
      { action: 'back' }, { action: 'launchApp', app: 'settings' },
    ]) {
      const command = compileStep(step, 'harmony');
      await assert.rejects(dispatchStep(device, identity, command.step, command.observation, signal),
        { message: reason }, JSON.stringify(step));
    }
    assert.deepEqual(device.writes, []);
  });
}

test('Appium lock wins even when the native tree still shows the last app', async () => {
  const device = phone(clear);
  device.isLocked = async () => true;
  for (const step of [{ kind: 'goHome' }, { kind: 'launch', app: 'settings' }, { kind: 'back' }])
    await assert.rejects(executeStep(device, 'android:phone', step), /DEVICE_LOCKED/);
  await assert.rejects(executeStep(device, 'android:phone', compileStep(tap, 'android').step), /DEVICE_LOCKED/);
  assert.deepEqual(device.writes, []);
});

test('gestures and diagnostics reject stale app trees without preparing the screen', async () => {
  const identity = 'android:phone';
  const gesture = { kind: 'swipe', from: { x: .5, y: .8 }, to: { x: .5, y: .2 }, duration: 300 };
  for (const [power, lock, code] of [
    ['asleep', 'unlocked', 'DEVICE_LOCKED'],
    ['awake', 'swipe', 'DEVICE_LOCKED'],
    ['unknown', 'authentication', 'DEVICE_AUTH_REQUIRED'],
  ]) {
    const device = phone(clear);
    let probes = 0;
    device.screen = {
      async getLockState() { probes++; return { power, lock }; },
      wakeScreen: assert.fail, dismissLockScreen: assert.fail,
    };
    device.isLocked = async () => false;
    await assert.rejects(executeStep(device, identity, gesture, observationId(identity, clear)), { message: code });
    await assert.rejects(diagnosticView(device), error => diagnose(error) === code);
    assert.equal(probes, 2);
    assert.deepEqual(device.writes, []);
  }
});

test('a supplied screen report is reused without masking an independent driver lock', async () => {
  const device = phone(clear);
  let probes = 0;
  device.screen = { async getLockState() { probes++; throw Error('unsupported'); } };
  device.isLocked = async () => true;
  await assert.rejects(checkDeviceLock(device, { power: 'awake', lock: 'unlocked' }), /DEVICE_LOCKED/);
  assert.equal(probes, 0);
  await assert.rejects(diagnosticView(device), /DEVICE_LOCKED/);
  device.isLocked = async () => false;
  assert.equal(await diagnosticView(device), clear);
  assert.equal(probes, 2);
});

test('Bluetooth setup cannot open Settings on a locked device', async () => {
  const device = phone(locked);
  const identity = 'harmony:phone';
  await assert.rejects(ActionExecutor.settings(device, signal).move('settings'), /DEVICE_LOCKED/);
  const result = await executeRound(device, identity, { decide: assert.fail }, signal);
  assert.equal(result.reason, 'DEVICE_LOCKED');
  assert.deepEqual(device.writes, []);
});

test('the Android settings session also disables automatic unlock', async t => {
  t.mock.method(globalThis, 'fetch', async (_, request) => {
    assert.equal(JSON.parse(request.body).capabilities.alwaysMatch['appium:skipUnlock'], true);
    return Response.json({ value: { sessionId: 'test' } });
  });
  await WebDriver.open('android', 'phone', assert.fail, 'settings');
});

test('abort during the last guard or lock probe suppresses the gesture', async () => {
  const gesture = { kind: 'swipe', from: { x: 0.5, y: 0.8 }, to: { x: 0.5, y: 0.2 }, duration: 100 };
  for (const probe of [true, false]) {
    const controller = new AbortController();
    const abort = () => controller.abort(Error('CANCELLED'));
    const device = phone(clear);
    if (probe) device.isLocked = async () => { abort(); return false; };
    await assert.rejects(executeStep(device, 'android:phone', gesture, undefined, controller.signal,
      probe ? undefined : { beforeSwipe: abort }), /CANCELLED/);
    assert.deepEqual(device.writes, []);
  }
});

test('a transient observation retry checks the device lock again', async () => {
  const device = phone(clear);
  let count = 0;
  device.isLocked = async () => ++count === 2;
  device.snapshot = async () => { throw Error('OBSERVATION_TIMEOUT'); };
  await assert.rejects(executeStep(device, 'android:phone', { kind: 'back' }), /DEVICE_LOCKED/);
  assert.deepEqual(device.writes, []);
});

test('the compatibility export uses the executor and respects a task-specific precondition', async () => {
  assert.equal(executeStep, dispatchStep);
  const device = phone(clear);
  const executor = new ActionExecutor(device, 'android:phone', signal);
  await assert.rejects(executor.execute({ kind: 'back' }, undefined, () => { throw Error('APP_OUT_OF_SCOPE'); }),
    /APP_OUT_OF_SCOPE/);
  await assert.rejects(executor.tapWhen(() => ({ x: 2, y: 0.5 }), assert.fail), /COORDINATE_OUT_OF_RANGE/);
  assert.deepEqual(device.writes, []);
});
