import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { AndroidAdapter } from '../../../dist/devices/android/adapter.js';
import { AndroidHierarchy } from '../../../dist/devices/android/visual.js';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';
import { executeStep } from '../../../dist/execution/executor.js';
import { guardObservation } from '../../../dist/execution/guards.js';

const app = 'example.feed', identity = 'android:fixture';
const tap = { kind: 'tap', point: { x: .5, y: .25 } };
const swipe = { kind: 'swipe', from: { x: .5, y: .8 }, to: { x: .5, y: .2 }, duration: 405 };

async function openPhone(t) {
  const frame = await sharp({ create: { width: 321, height: 641, channels: 3, background: 'white' } })
    .composite([{ top: 100, left: 40, input: { create: { width: 20, height: 40, channels: 3, background: 'blue' } } }])
    .png().toBuffer();
  const state = { activity: '.VisitorMainTabActivity', user: 'u0', owner: 'ab', flags: 'HARDWARE_ACCELERATED',
    power: 'Awake', keyboard: 'mInputShown=false', calls: [], writes: [], journal: [], now: 0 };
  t.mock.method(performance, 'now', () => state.now);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const cmd = opts.body && JSON.parse(opts.body).script || new URL(url).pathname.split('/').at(-1);
    state.calls.push(cmd);
    const reply = value => Response.json({ value });
    switch (cmd) {
      case 'session': return reply({ sessionId: 'fixture' });
      case 'mobile: getCurrentPackage': return reply(app);
      case 'mobile: getCurrentActivity': return reply(state.appiumActivity ?? state.activity);
      case 'rotation': return reply({ z: 0 });
      case 'rect': return reply({ width: 321, height: 641 });
      case 'source':
        if (state.recovered) return reply('<node package="' + app + '" class="Button" text="Ready" bounds="[1,2][30,40]"/>');
        state.now += 20_000;
        state.onTimeout?.();
        throw new DOMException('source stalled', 'TimeoutError');
      case 'actions': return reply(null);
      default: assert.fail('unexpected WebDriver call ' + cmd);
    }
  });
  t.mock.method(AndroidAdapter.prototype, 'shell', async args => {
    const current = state.packageName ?? app;
    const title = 'Window{' + state.owner + ' ' + state.user + ' ' + current + '/' + state.activity + '}';
    if (args[0] === 'input') {
      state.writes.push(args);
      if (state.lost) throw Error('lost response');
      return state.reply ?? '';
    }
    switch (args.join(' ')) {
      case 'dumpsys power': return 'mWakefulness=' + state.power;
      case 'dumpsys window policy': return 'KeyguardServiceDelegate\nshowing=false\nsecure=true';
      case 'dumpsys input_method': return state.keyboard;
      case 'dumpsys window': return 'mCurrentFocus=' + title + '\nWindow #0 ' + title + ':\n  mAttrs={fl=' + state.flags + '}';
      case 'dumpsys window displays':
        state.onCheck?.();
        return 'Display: mDisplayId=0\n mCurrentFocus=' + title + '\n DisplayFrames w=321 h=641 r=0';
      case 'dumpsys activity activities':
        if (state.transitioning) return '';
        return 'mResumedActivity: ActivityRecord{abcd ' + state.user + ' ' + current + '/' + state.activity + ' t22}';
      default: assert.fail(args.join(' '));
    }
  });
  const hierarchy = new AndroidHierarchy(async () => {
    state.onFrame?.();
    return frame;
  });
  const phone = await WebDriver.open('android', 'fixture', async (kind, perform, verify) => {
    state.journal.push({ kind, verify });
    await perform();
  }, 'foreground', { androidHierarchy: hierarchy });
  return { phone, state };
}

async function setup(t) {
  const { phone, state } = await openPhone(t);
  const first = await phone.snapshot();
  assert.ok(first.visualFallback);
  state.calls.length = 0;
  return { phone, state, first };
}

test('a splash activity replaced during a stalled source is observed on the settled window without another Appium read', async t => {
  const { phone, state } = await openPhone(t);
  state.onTimeout = () => { state.activity = '.Feed'; state.owner = 'dc'; };
  let reports = 0;
  state.onCheck = () => { state.transitioning = ++reports === 1; };
  const view = await phone.snapshot();
  assert.equal(view.window, '.Feed');
  assert.equal(view.windowIdentity, 'Window{dc u0 example.feed/.Feed}');
  assert.ok(view.visualFallback);
  assert.equal(state.calls.at(-1), 'source');
  assert.equal(state.calls.filter(c => c === 'source').length, 1);
  state.calls.length = 0;
  const fresh = await phone.snapshot();
  guardObservation(identity, view, tap)(fresh);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(state.journal, []);
});

for (const [name, change, reason] of [
  ['another app', { packageName: 'other.app' }, /STALE_OBSERVATION/],
  ['a secure activity', { flags: 'SECURE' }, /SENSITIVE_OR_BLOCKED_SCREEN/],
  ['a locked phone', { power: 'Asleep' }, /DEVICE_LOCKED/],
  ['a focused editor', { keyboard: 'mInputShown=true\nmInputEditorInfo:\n  inputType=0x1\n  packageName=example.feed' }, /STALE_OBSERVATION/],
]) test('a source timeout cannot follow the launch into ' + name, async t => {
  const { phone, state } = await openPhone(t);
  state.onTimeout = () => Object.assign(state, { activity: '.Feed' }, change);
  let images = 0;
  state.onFrame = () => { images++; };
  await assert.rejects(phone.snapshot(), reason);
  assert.equal(images, 0);
  assert.deepEqual(state.journal, []);
});

test('a change during the replacement capture still invalidates that frame', async t => {
  const { phone, state } = await openPhone(t);
  state.onTimeout = () => { state.activity = '.Feed'; };
  state.onFrame = () => { state.owner = 'cd'; };
  await assert.rejects(phone.snapshot(), /STALE_OBSERVATION/);
  assert.deepEqual(state.journal, []);
});

test('losing the device during a replacement capture does not retry through the blocked Appium session', async t => {
  const { phone, state } = await openPhone(t);
  state.onTimeout = () => { state.activity = '.Feed'; };
  state.onFrame = () => { throw Error('DEVICE_OFFLINE'); };
  await assert.rejects(phone.snapshot(), /DEVICE_OFFLINE/);
  assert.equal(state.calls.at(-1), 'source');
  assert.deepEqual(state.journal, []);
});

test('bridge gestures use the guarded executor, one dispatch and the verified display coordinates', async t => {
  const { phone, state, first } = await setup(t);
  for (const step of [tap, swipe, { kind: 'back' }]) {
    const result = await executeStep(phone, identity, step, guardObservation(identity, first, step));
    assert.equal(result.status, 'succeeded');
  }
  assert.deepEqual(state.journal.map(j => j.kind), ['tap', 'swipe', 'back']);
  assert.deepEqual(state.writes, [
    ['input', 'tap', '160', '160'], ['input', 'swipe', '160', '512', '160', '128', '405'],
    ['input', 'keyevent', 'KEYCODE_BACK'],
  ]);
  assert.deepEqual(state.calls, []);
});

test('same-app activity changes require new evidence without waiting behind a stalled source', async t => {
  const { phone, state, first } = await setup(t);
  state.activity = app + '.SearchActivity';
  state.owner = 'de';
  await assert.rejects(phone.perform(tap, first), /STALE_OBSERVATION/);
  state.transitioning = true;
  await assert.rejects(phone.snapshot(), /FOREGROUND_WINDOW_AMBIGUOUS/);
  await assert.rejects(phone.back(), /STALE_OBSERVATION/);
  state.transitioning = false;
  const fresh = await phone.snapshot();
  assert.equal(fresh.window, state.activity);
  assert.notEqual(fresh.windowIdentity, first.windowIdentity);
  assert.throws(() => guardObservation(identity, first, tap)(fresh), /STALE_OBSERVATION/);
  await assert.rejects(phone.perform(tap, first), /STALE_OBSERVATION/);
  assert.deepEqual(state.journal, []);
  await phone.perform(tap, fresh);
  assert.deepEqual(state.calls, []);
  state.now += 31_000;
  state.recovered = true;
  state.appiumActivity = '.SearchActivity';
  const native = await phone.snapshot();
  assert.equal(native.controls[0].labels[0], 'Ready');
  await phone.perform(tap, native);
  assert.ok(state.calls.includes('source') && state.calls.includes('actions'));
  assert.equal(state.writes.length, 1);
});

test('a source timeout on an unchanged activity avoids repeatedly stalling the same chat', async t => {
  const { phone, state } = await setup(t);
  state.now += 31_000;
  state.recovered = true;
  assert.ok((await phone.snapshot()).visualFallback);
  assert.ok(!state.calls.includes('source'));
  state.now += 35_000;
  assert.equal((await phone.snapshot()).controls[0].labels[0], 'Ready');
  assert.ok(state.calls.includes('source'));
});

test('recent apps uses one guarded system key behind a stalled Appium source and never reuses or retries the frame', async t => {
  const { phone, state, first } = await setup(t);
  const recent = { kind: 'recentApps' };
  state.flags = 'SECURE';
  await assert.rejects(phone.perform(recent, first), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(state.journal, []);
  state.flags = 'HARDWARE_ACCELERATED';
  await assert.rejects(phone.perform(recent, first), /STALE_OBSERVATION/);
  const result = await executeStep(phone, identity, recent);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.foregroundVerified, undefined);
  state.lost = true;
  const fresh = await phone.snapshot();
  await assert.rejects(phone.perform(recent, fresh), /lost response/);
  await assert.rejects(phone.perform(recent, fresh), /STALE_OBSERVATION/);
  assert.deepEqual(state.journal.map(j => j.kind), ['recentApps', 'recentApps']);
  assert.deepEqual(state.writes, [
    ['input', 'keyevent', 'KEYCODE_APP_SWITCH'], ['input', 'keyevent', 'KEYCODE_APP_SWITCH'],
  ]);
  assert.deepEqual(state.calls, []);
});

test('pre-dispatch changes to the bridge, lock, editor or secure bit stop even a previously verified tap', async t => {
  const { phone, state } = await setup(t);
  for (const [field, value, error] of [
    ['user', 'u10', /STALE_OBSERVATION/], ['owner', 'ba', /STALE_OBSERVATION/],
    ['power', 'Asleep', /DEVICE_LOCKED/], ['flags', 'SECURE', /SENSITIVE_OR_BLOCKED_SCREEN/],
    ['keyboard', 'mInputShown=true', /OBSERVATION_INCOMPLETE/],
  ]) {
    const view = await phone.snapshot();
    const old = state[field];
    state[field] = value;
    await assert.rejects(phone.perform(tap, view), error);
    state[field] = old;
  }
  const ctrl = new AbortController();
  const view = await phone.snapshot();
  state.onCheck = () => ctrl.abort(Error('CANCELLED'));
  await assert.rejects(phone.perform(swipe, view, undefined, ctrl.signal), /CANCELLED/);
  assert.deepEqual(state.journal, []);
  assert.deepEqual(state.calls, []);
});

test('a blocked post-capture probe cannot authorize a later bridge Back', async t => {
  const { phone, state } = await setup(t);
  state.onFrame = () => { state.flags = 'SECURE'; };
  await assert.rejects(phone.snapshot(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  state.flags = 'HARDWARE_ACCELERATED';
  await assert.rejects(phone.back(), /STALE_OBSERVATION/);
  assert.deepEqual(state.journal, []);
  assert.deepEqual(state.calls, []);
});

test('a failed bridge dispatch preserves its verifier and never falls back to Appium or reuses the frame', async t => {
  const { phone, state, first } = await setup(t);
  state.lost = true;
  const verify = async () => false;
  await assert.rejects(phone.perform(swipe, first, undefined, undefined, verify), /lost response/);
  await assert.rejects(phone.perform(swipe, first), /STALE_OBSERVATION/);
  assert.equal(state.journal[0].verify, verify);
  state.lost = false;
  state.reply = 'Error: unsupported input';
  await phone.snapshot();
  await assert.rejects(phone.back(), /ANDROID_INPUT_UNCONFIRMED/);
  assert.equal(state.writes.length, 2);
  assert.equal(state.journal.length, 2);
  assert.deepEqual(state.calls, []);
});
