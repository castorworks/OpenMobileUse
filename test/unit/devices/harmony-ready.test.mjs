import assert from 'node:assert/strict';
import test from 'node:test';
import { Harmony } from '../../../dist/devices/harmony/driver.js';
import { ensureDeviceReady } from '../../../dist/skills/readiness.js';

const scene = 'com.ohos.sceneboard';
const lockView = () => ({
  app: scene, width: 1216, height: 2688, rotation: 0,
  controls: [
    { id: 'session16', role: 'WindowScene' },
    { id: 'ScreenLockRootComponent', role: 'Stack' },
    { id: 'MainPageView_Screen_Lock_Home', role: 'Stack' },
  ],
});
const windowDump = (name, id = '16') =>
  `${name}   0   4112    ${id}    2110 1    0    2000 0\r\nFocus window: ${id}\r\nAll Focus window:`;
const flags = (device, screen) => ` * deviceLocked  \t\t${device}\t\t100\r\n * screenLocked  \t\t${screen}\t\t100`;

function fixture() {
  const commands = [], actions = [];
  const state = {
    power: 'AWAKE', lock: flags(false, true), windows: windowDump('SCBScreenLock13'),
    view: lockView(), reply: 'No Error',
  };
  const phone = new Harmony('mock', async (kind, perform, verify) => {
    actions.push(kind);
    try { await perform(); }
    catch (error) { if (!await verify?.()) throw error; }
  });
  phone.shell = async (...args) => {
    if (args[0] === 'testhelper') {
      if (args[1] === 'help') return state.help ?? '  hide-keyboard    Hide input method keyboard';
      commands.push(args);
      state.onInput?.();
      return state.reply;
    }
    if (args[0] === 'uitest') {
      commands.push(args.slice(2));
      state.onInput?.();
      return state.reply;
    }
    assert.equal(args[0], 'hidumper');
    if (args[2] === 'PowerManagerService') return `Current State: ${state.power}  Reason: 12\nState: AWAKE`;
    if (args[2] === 'ScreenlockService') return state.lock;
    if (args[2] === 'WindowManagerService') return state.windows;
    assert.fail('unexpected probe');
  };
  phone.snapshot = async () => state.view;
  return { phone, commands, actions, state };
}

test('Harmony distinguishes a swipe lock from authentication, even if a system overlay hides the clock', async () => {
  const { phone, state } = fixture();
  state.view = { app: scene, controls: [] };
  state.power = 'SLEEP';
  assert.deepEqual(await phone.screen.getLockState(), { power: 'asleep', lock: 'swipe' });
  assert.equal(await phone.isLocked(), true);
  state.lock = flags(true, true);
  assert.equal((await phone.screen.getLockState()).lock, 'authentication');
  state.lock = flags(false, false);
  assert.equal(await phone.isLocked(), false);
  phone.shell = async () => { throw Error('unavailable'); };
  assert.deepEqual(await phone.screen.getLockState(), { power: 'unknown', lock: 'unknown' });
  await assert.rejects(phone.isLocked(), /LOCK_STATE_UNAVAILABLE/);
});

test('Harmony rechecks the power toggle and journals one verified lock gesture', async () => {
  const { phone, commands, actions, state } = fixture();
  state.power = 'SLEEP';
  await phone.screen.wakeScreen();
  state.power = 'AWAKE';
  await phone.screen.wakeScreen();
  await phone.screen.dismissLockScreen();
  state.lock = flags(false, false);
  await phone.screen.dismissLockScreen();
  assert.deepEqual(actions, ['wakeScreen', 'dismissLockScreen']);
  assert.deepEqual(commands, [['keyEvent', 'Power'], ['swipe', '608', '2445', '608', '699', '5135']]);
});

test('Harmony preparation returns the newly verified page and stops before a credential challenge', async () => {
  for (const auth of [false, true]) {
    const { phone, actions, state } = fixture();
    const desktop = { ...lockView(), controls: [{ id: 'workspace', role: 'Stack' }] };
    state.power = 'SLEEP';
    state.onInput = () => {
      if (state.power === 'SLEEP') state.power = 'AWAKE';
      else {
        state.lock = flags(auth, auth);
        if (!auth) state.view = desktop;
      }
    };
    const ready = ensureDeviceReady(phone, AbortSignal.timeout(5000));
    if (auth) await assert.rejects(ready, /DEVICE_AUTH_REQUIRED/);
    else assert.equal(await ready, desktop);
    assert.deepEqual(actions, ['wakeScreen', 'dismissLockScreen']);
  }
});

test('Harmony never dispatches on uncertain power, conflicting lock reports, credentials, or cancellation', async () => {
  const { phone, state, commands } = fixture();
  state.power = 'UNKNOWN';
  await assert.rejects(phone.screen.wakeScreen(), /DEVICE_LOCKED/);
  state.power = 'AWAKE';
  state.lock += '\n' + flags(true, true);
  await assert.rejects(phone.screen.dismissLockScreen(), /DEVICE_LOCKED/);
  state.lock = flags(true, true);
  await assert.rejects(phone.screen.dismissLockScreen(), /DEVICE_AUTH_REQUIRED/);
  state.lock = flags(false, true);
  state.view.controls.push({ id: 'PinPad', role: 'Stack' });
  await assert.rejects(phone.screen.dismissLockScreen(), /DEVICE_AUTH_REQUIRED/);
  const abort = new AbortController();
  phone.snapshot = async () => { abort.abort(Error('CANCELLED')); return lockView(); };
  await assert.rejects(phone.screen.dismissLockScreen(abort.signal), /CANCELLED/);
  assert.deepEqual(commands, []);
});

test('Harmony ignores an overlay and a stale window and only swipes a focused native lock home', async () => {
  const { phone, state, commands } = fixture();
  let reads = 0;
  phone.snapshot = async () => {
    assert.equal(commands.length, 0);
    reads++;
    state.windows = reads === 1 ? windowDump('SCBSysDialogUpper38') :
      windowDump('SCBScreenLock13', reads === 2 ? '56' : '16');
    if (reads === 3) return { ...lockView(), app: 'example.fake' };
    return lockView();
  };
  await phone.screen.dismissLockScreen();
  assert.equal(reads, 4);
  assert.equal(commands.length, 1);
});

test('Harmony verifies a lost gesture receipt from system state and never resends it', async () => {
  for (const changed of [true, false]) {
    const { phone, state, commands } = fixture();
    state.reply = '';
    if (changed) state.onInput = () => { state.lock = flags(false, false); };
    if (changed) await phone.screen.dismissLockScreen();
    else await assert.rejects(phone.screen.dismissLockScreen(), /HDC_INPUT_FAILED/);
    assert.equal(commands.length, 1);
  }
});

test('Harmony Home requires the unlocked desktop window and dispatches the Home key at most once', async () => {
  for (const reply of ['No Error', '']) {
    const { phone, state, actions, commands } = fixture();
    state.lock = flags(false, false);
    state.windows = windowDump('example.reader');
    state.reply = reply;
    state.onInput = () => { state.windows = windowDump('SCBDesktop8'); };
    assert.equal(await phone.goHome(), scene);
    assert.equal(await phone.goHome(), scene);
    assert.deepEqual(actions, ['goHome']);
    assert.deepEqual(commands, [['keyEvent', 'Home']]);
  }
});

test('Harmony Home refuses a lock, an unknown focus, or a stale SceneBoard desktop', async () => {
  const { phone, state, actions } = fixture();
  state.windows = windowDump('SCBDesktop8');
  await assert.rejects(phone.goHome(), /DEVICE_LOCKED/);
  state.lock = flags(false, false);
  state.windows = '';
  await assert.rejects(phone.goHome(), /HOME_UNAVAILABLE/);
  assert.deepEqual(actions, []);
  state.windows = windowDump('example.reader');
  state.onInput = () => { state.windows = windowDump('SCBDesktop8'); state.lock = flags(true, true); };
  await assert.rejects(phone.goHome(), /DEVICE_AUTH_REQUIRED/);
  assert.deepEqual(actions, ['goHome']);
});

function keyboardDump(z, id = '16', type = '2105') {
  return [
    'WindowName   DisplayId Pid  WinId Type Mode Flag ZOrd Orientation [ x y w h ]',
    `example.editor 0 4112 ${id} 1 1 0 1 0 [ 0 0 1216 1667 ]`,
    `panel 0 2334 12 ${type} 1 0 ${z} 0 [ 0 1667 1216 1021 ]`,
    `Focus window: ${id}`,
  ].join('\r\n');
}

function keyboard() {
  const context = fixture();
  context.state.view = {
    app: 'example.editor', window: '16/main/notes/[0,0][1216,1667]',
    controls: [{ id: 'message', editable: true, focused: true, enabled: true }],
  };
  context.state.windows = keyboardDump(40);
  context.state.lock = flags(false, false);
  context.state.reply = 'Keyboard hidden successfully.';
  return context;
}

test('Harmony hides the foreground IME once and verifies the same window without sending Back', async () => {
  for (const type of ['2105', '2134']) {
    const { phone, commands, actions, state } = keyboard();
    state.windows = keyboardDump(40, '16', type);
    state.onInput = () => { state.windows = keyboardDump(-1, '16', type); };
    await phone.dismissKeyboard();
    await phone.dismissKeyboard();
    assert.deepEqual(actions, ['dismissKeyboard']);
    assert.deepEqual(commands, [['testhelper', 'hide-keyboard']]);
  }
});

test('Harmony does not dispatch on unsupported, uncertain, out-of-focus or protected input', async () => {
  for (const update of [
    state => { state.help = 'unknown command'; },
    state => { state.windows = ''; },
    state => { state.windows = keyboardDump('unknown'); },
    state => { state.view.controls[0].focused = false; },
    state => { state.view.controls[0].secret = true; },
    state => { state.lock = flags(true, true); },
  ]) {
    const { phone, commands, actions, state } = keyboard();
    update(state);
    await assert.rejects(phone.dismissKeyboard(), /KEYBOARD_UNAVAILABLE|SENSITIVE_OR_BLOCKED_SCREEN|DEVICE_AUTH_REQUIRED/);
    assert.deepEqual(actions, []);
    assert.deepEqual(commands, []);
  }
  const { phone, state, actions } = keyboard();
  state.windows = keyboardDump(40, '42');
  await assert.rejects(phone.dismissKeyboard(), /STALE_OBSERVATION/);
  await assert.rejects(phone.dismissKeyboard(AbortSignal.abort(Error('CANCELLED'))), /CANCELLED/);
  assert.deepEqual(actions, []);
});

test('Harmony does not count a changed foreground or an acknowledged but still visible keyboard as success', async () => {
  for (const update of [() => {}, state => { state.windows = keyboardDump(-1, '92'); }]) {
    const { phone, commands, state } = keyboard();
    state.onInput = () => update(state);
    await assert.rejects(phone.dismissKeyboard(), /KEYBOARD_DISMISS_UNVERIFIED/);
    assert.deepEqual(commands, [['testhelper', 'hide-keyboard']]);
  }
});
