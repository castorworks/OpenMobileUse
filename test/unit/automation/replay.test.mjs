import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareReplay, replayRecording } from '../../../dist/automation/recording/replay.js';
import { recordStep } from '../../../dist/automation/recording/step.js';

const app = 'example.notes';
const button = { id: 'open', role: 'Button', labels: ['Open'], bounds: { x: 10, y: 20, width: 50, height: 40 },
  enabled: true, editable: false, secret: false, clickable: true };
const editor = { ...button, id: 'query', role: 'EditText', labels: ['Search'], editable: true, value: '' };
const page = (...controls) => ({ app, window: 'main', width: 200, height: 400, rotation: 0, controls });
const tap = recordStep(page(button), { action: 'tap', id: button.id, role: button.role }, button);
const input = recordStep(page(editor), { action: 'input', id: editor.id, text: '示例', replace: true }, editor);
const check = { action: 'check', inApp: app, id: 'open', reading: { label: 'Open' } };
const swipe = recordStep(page(button, { ...button, id: 'more', labels: ['More'] }),
  { action: 'swipe', fromX: 0.5, toX: 0.5, fromY: 0.8, toY: 0.25 });
const prepare = (...steps) => prepareReplay({ platform: 'android', steps }, 'android');

function fixture(view) {
  const writes = [], progress = [];
  const device = {
    async snapshot() { return structuredClone(view); },
    async perform(command) { writes.push(command.kind); },
    async back() { writes.push('back'); },
  };
  const run = (plan, signal = AbortSignal.timeout(3000)) =>
    replayRecording(plan, device, 'android:mock', signal, (index, action) => progress.push([index, action]));
  return { writes, progress, device, run };
}

test('the whole recording must be valid, portable and supported before any dispatch', async () => {
  for (const patch of [{ steps: [] }, { steps: Array(1001).fill(check) }, { schemaVersion: 2 }, { platform: null },
    { extra: true }, { steps: [{ ...input, text: 42 }] }, { steps: [{ ...tap, data: {} }] },
    { steps: [{ ...check, reading: { checked: 1 } }] }])
    await assert.rejects(prepareReplay({ platform: 'android', steps: [tap], ...patch }, 'android'), /INVALID_RECORDING/);
  await assert.rejects(prepareReplay({ platform: 'ios', steps: [tap] }, 'android'), /RECORDING_PLATFORM_MISMATCH/);
  for (const action of ['tapImage', 'inputFocused', 'handoffText', 'drag', 'editMenu', 'unknown'])
    await assert.rejects(prepare(tap, { action, inApp: app }), /UNSUPPORTED_REPLAY_STEP/);
  for (const step of [
    { action: 'tap', inApp: app, x: 0.5, y: 0.2, screen: swipe.screen },
    { ...tap, inApp: undefined }, { ...tap, label: 'Delete', id: undefined },
    { action: 'tap', inApp: app, label: '发送' }, { ...tap, id: 'btnConfirm' }, { ...tap, id: 'btn_send' },
    { ...tap, reading: { checked: false } }, { ...tap, observation: 'a'.repeat(64) },
    { ...input, reading: undefined }, { ...input, text: 'a\nb' }, { ...input, text: '123456' },
    { ...input, text: '验证码' }, { ...input, id: 'otpCode' }, { ...input, reading: { value: '••••' } },
    { action: 'back', inApp: app }, { ...swipe, screen: undefined }, { ...swipe, toX: 0.9 },
    { ...swipe, screen: { ...swipe.screen, anchors: [] } },
  ]) await assert.rejects(prepare(tap, step), /UNSAFE_REPLAY_STEP|INVALID_RECORDING/);
});

test('recent apps replay uses the same platform and foreground guards as other system keys', async () => {
  const recent = recordStep(page(button), { action: 'recentApps' });
  assert.deepEqual(recent, { action: 'recentApps', inApp: app });
  const plan = await prepare(recent);
  const phone = fixture(page(button));
  await phone.run(plan);
  assert.deepEqual(phone.writes, ['recentApps']);
  assert.deepEqual(phone.progress, [[1, 'recentApps']]);
  await assert.rejects(prepare({ action: 'recentApps' }), /UNSAFE_REPLAY_STEP/);
  await assert.rejects(prepare({ ...recent, id: 'open' }), /INVALID_RECORDING/);
  const other = fixture({ ...page(button), app: 'other.app' });
  await assert.rejects(other.run(plan), /REPLAY_CONTEXT_CHANGED/);
  assert.deepEqual(other.writes, []);
});

test('replay refuses a changed app, geometry, landmarks, reading or target before dispatch', async () => {
  const plan = await prepare(tap);
  for (const screen of [
    { ...page(button), app: 'other.app' }, { ...page(button), visualFallback: { fingerprint: 'a' } },
    page({ ...button, labels: ['Other'] }), page(button, button), page(),
  ]) {
    const phone = fixture(screen);
    await assert.rejects(phone.run(plan), /REPLAY_CONTEXT_CHANGED/);
    assert.deepEqual(phone.writes, []);
  }
  const motion = await prepare(swipe);
  const base = page(button, { ...button, id: 'more', labels: ['More'] });
  for (const screen of [page(button), { ...base, width: 201 }, { ...base, rotation: 90 }]) {
    const phone = fixture(screen);
    await assert.rejects(phone.run(motion), /REPLAY_CONTEXT_CHANGED/);
    assert.deepEqual(phone.writes, []);
  }
  const phone = fixture(base);
  await phone.run(motion);
  assert.deepEqual(phone.writes, ['swipe']);
});

test('the dispatcher rechecks live controls, including write actions hidden behind a harmless selector', async () => {
  for (const control of [
    { ...button, secret: true }, { ...button, labels: ['Open', 'Pay'] },
    { ...button, role: 'Switch', checked: true }, { ...button, labels: ['Delete'] },
  ]) {
    const phone = fixture(page(button));
    let reads = 0;
    phone.device.snapshot = async () => ++reads === 1 ? page(button) : page(control);
    await assert.rejects(phone.run(await prepare({ action: 'tap', inApp: app, id: 'open' })),
      /SENSITIVE_OR_BLOCKED_SCREEN|UNSAFE_REPLAY_STEP/);
    assert.deepEqual(phone.writes, []);
  }
  const phone = fixture(page({ ...button, id: 'btn_confirm' }));
  await assert.rejects(phone.run(await prepare({ action: 'tap', inApp: app, label: 'Open' })), /UNSAFE_REPLAY_STEP/);
  assert.deepEqual(phone.writes, []);
});

test('input requires an ordinary matching editor and a verified new value', async () => {
  const plan = await prepare(input);
  for (const change of [{ labels: ['Password'] }, { value: 'changed' }, { secret: true }, { value: '••••' }]) {
    const phone = fixture(page({ ...editor, ...change }));
    await assert.rejects(phone.run(plan), /SENSITIVE_OR_BLOCKED_SCREEN|UNSAFE_REPLAY_STEP|REPLAY_CONTEXT_CHANGED/);
    assert.deepEqual(phone.writes, []);
  }
  const view = page({ ...editor });
  const phone = fixture(view);
  await assert.rejects(phone.run(plan), /INPUT_NOT_VERIFIED/);
  assert.deepEqual(phone.writes, ['input']);
  assert.deepEqual(phone.progress, []);
  phone.device.perform = async command => { view.controls[0].value = command.text; };
  await phone.run(plan);
  assert.deepEqual(phone.progress, [[1, 'input']]);
});

test('only verified steps are reported, with no retry or later action after an error or cancellation', async () => {
  const phone = fixture(page(button));
  const plan = await prepare(check, tap, { action: 'goHome', inApp: app });
  phone.device.perform = async command => {
    phone.writes.push(command.kind);
    throw Error('ACTION_OUTCOME_UNKNOWN');
  };
  await assert.rejects(phone.run(plan), /ACTION_OUTCOME_UNKNOWN/);
  assert.deepEqual(phone.writes, ['tap']);
  assert.deepEqual(phone.progress, [[1, 'check']]);
  await assert.rejects(phone.run(plan, AbortSignal.abort(Error('CANCELLED'))), /CANCELLED/);
  await assert.rejects(phone.run(await prepare({ ...check, reading: { label: 'Other' } }, tap)), /REPLAY_CHECK_FAILED/);
  assert.deepEqual(phone.writes, ['tap']);
  assert.deepEqual(phone.progress, [[1, 'check']]);
});
