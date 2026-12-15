import assert from 'node:assert/strict';
import test from 'node:test';
import { availableSkills, deviceSkills } from '../../../dist/skills/registry.js';
import { compileStep } from '../../../dist/automation/scripts/compiler.js';
import { executeStep } from '../../../dist/execution/executor.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';

const view = { app: 'sample.app', window: 'main', width: 100, height: 200, rotation: 0, controls: [] };
const signal = new AbortController().signal;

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

test('app switching is idempotent and keyboard dismissal uses the same guarded path in scripts', async () => {
  let app = 'app.initial';
  const actions = [];
  const device = {
    snapshot: async () => ({ ...view, app }), foregroundApp: async () => app,
    async launch(step) { actions.push('launch'); return app = step.app; },
    async dismissKeyboard() { actions.push('hide'); },
    back: assert.fail,
  };
  const script = await compileScript({ steps: [
    { action: 'switchApp', app: 'app.target' },
    { action: 'switchApp', app: 'app.target' },
    { action: 'dismissKeyboard', inApp: 'app.target' },
  ] }, 'harmony');
  const report = await executeRound(device, 'harmony:1', { script }, signal);
  assert.equal(report.status, 'succeeded');
  assert.deepEqual(report.steps.map(step => step.action), ['switchApp', 'switchApp', 'dismissKeyboard']);
  assert.deepEqual(actions, ['launch', 'hide']);
  device.snapshot = async () => ({ ...view, controls: [{ secret: true }] });
  await assert.rejects(executeStep(device, 'harmony:1', { kind: 'dismissKeyboard' }), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(actions, ['launch', 'hide']);
});

test('preparation waits for transient dialogs and hands protected prompts to the user without a tap', async () => {
  const alert = { ...view, controls: [{ role: 'Alert' }] };
  const queue = [alert, view, { ...view, controls: [{ role: 'Dialog', editable: true }] }];
  const skills = deviceSkills({ snapshot: async () => queue.shift(), perform: assert.fail });
  assert.equal(await skills.ensureDeviceReady(signal), view);
  await assert.rejects(skills.ensureDeviceReady(signal), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.equal(queue.length, 0);
});
