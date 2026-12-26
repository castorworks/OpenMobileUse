import assert from 'node:assert/strict';
import test from 'node:test';
import { availableSkills, deviceSkills } from '../../../dist/skills/registry.js';
import { compileStep } from '../../../dist/execution/steps.js';
import { executeStep } from '../../../dist/execution/executor.js';

const view = { app: 'sample.app', window: 'main', width: 100, height: 200, rotation: 0, controls: [] };
const signal = new AbortController().signal;

test('writes require a confirmed unlock when lock probes are present', async () => {
  const fail = async () => { throw Error('PROBE_UNAVAILABLE'); };
  const unlocked = async () => ({ power: 'unknown', lock: 'unlocked' });
  let taps = 0;
  const tap = probes => executeStep({ ...probes, snapshot: async () => view, perform: async () => { taps++; } },
    'android:fixture', { kind: 'tap', point: { x: 0.3, y: 0.2 } });
  for (const probes of [
    { screen: { getLockState: fail }, isLocked: fail },
    { screen: { getLockState: async () => ({ power: 'awake', lock: 'unknown' }) } },
    { isLocked: fail },
  ]) await assert.rejects(tap(probes), /LOCK_STATE_UNAVAILABLE/);
  await assert.rejects(tap({ screen: { getLockState: unlocked }, isLocked: async () => true }), /DEVICE_LOCKED/);
  assert.equal(taps, 0);
  await tap({ screen: { getLockState: fail }, isLocked: async () => false });
  await tap({ screen: { getLockState: unlocked }, isLocked: fail });
  await tap({});
  assert.equal(taps, 3);
});

test('skill discovery reflects the session, including platforms without a wake or swipe command', async () => {
  const screen = { getLockState: async () => ({ power: 'unknown', lock: 'authentication' }) };
  const skills = deviceSkills({ screen, snapshot: assert.fail });
  assert.deepEqual(availableSkills(skills), ['ensureDeviceReady', 'recoverDevice', 'handleSystemDialog', 'getLockState']);
  await assert.rejects(skills.ensureDeviceReady(signal), /DEVICE_AUTH_REQUIRED/);
  assert.equal(availableSkills(deviceSkills({ goHome() {} })).includes('goHome'), true);
  assert.equal(availableSkills(skills).includes('goHome'), false);
});

test('a cancelled probe cannot toggle power or send a gesture, even if the last read allowed it', async () => {
  const controller = new AbortController();
  const skills = deviceSkills({ screen: {
    async getLockState() { controller.abort(Error('CANCELLED')); return { power: 'asleep', lock: 'swipe' }; },
    wakeScreen: assert.fail, dismissLockScreen: assert.fail,
  } });
  await assert.rejects(skills.ensureDeviceReady(controller.signal), /CANCELLED/);
});

test('all platforms accept the same Home action, verify the foreground and reject unsupported drivers', async () => {
  for (const platform of ['android', 'ios', 'harmony']) {
    const { step } = await compileStep({ action: 'goHome' }, platform);
    const device = { snapshot: async () => view, foregroundApp: async () => 'example.desktop' };
    await assert.rejects(executeStep(device, platform, step), /HOME_UNAVAILABLE/);
    device.goHome = async () => 'example.desktop';
    const result = await executeStep(device, platform, step);
    assert.equal(result.foregroundVerified, true);
    assert.equal(result.foregroundApp, 'example.desktop');
  }
});

test('app switching is idempotent and keyboard dismissal checks the active screen', async () => {
  let app = 'app.initial';
  const actions = [];
  const device = {
    snapshot: async () => ({ ...view, app }), foregroundApp: async () => app,
    async launch(step) { actions.push('launch'); return app = step.app; },
    async dismissKeyboard() { actions.push('hide'); },
    back: assert.fail,
  };
  const { step } = compileStep({ action: 'switchApp', app: 'app.target' }, 'harmony');
  await executeStep(device, 'harmony:1', step);
  await executeStep(device, 'harmony:1', step);
  await executeStep(device, 'harmony:1', { kind: 'dismissKeyboard' });
  assert.deepEqual(actions, ['launch', 'hide']);
  device.snapshot = async () => ({ ...view, controls: [{ secret: true }] });
  await assert.rejects(executeStep(device, 'harmony:1', { kind: 'dismissKeyboard' }), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(actions, ['launch', 'hide']);
});

test('preparation waits for transient dialogs and returns persistent prompts without a tap', async () => {
  const alert = { ...view, controls: [{ role: 'Alert' }] };
  const queue = [alert, view, { ...view, controls: [{ role: 'Dialog', editable: true }] }];
  const skills = deviceSkills({ snapshot: async () => queue.shift(), perform: assert.fail });
  assert.equal(await skills.ensureDeviceReady(signal), view);
  assert.equal((await skills.ensureDeviceReady(signal)).controls[0].role, 'Dialog');
  assert.equal(queue.length, 0);
});
