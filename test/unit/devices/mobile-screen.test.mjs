import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureDeviceReady } from '../../../dist/skills/readiness.js';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';

const locked = `WINDOW MANAGER POLICY STATE
  KeyguardServiceDelegate
    showing=true
    occluded=false
    secure=false
    currentUser=0
    KeyguardStateMonitor
      mIsShowing=true
      mSimSecure=false
      mInputRestricted=true
      mCurrentUserId=0`;
const unlocked = locked.replace('showing=true', 'showing=false')
  .replace('mIsShowing=true', 'mIsShowing=false').replace('mInputRestricted=true', 'mInputRestricted=false');
const androidView = {
  app: 'com.android.systemui', width: 101, height: 201,
  controls: [{ id: 'com.android.systemui:id/keyguard_status_view', role: 'android.widget.FrameLayout' }],
};
const springboard = {
  app: 'com.apple.springboard', controls: [{ role: 'XCUIElementTypeIcon', enabled: true, id: 'App' }],
};
const appSource = content => '<XCUIElementTypeApplication type="XCUIElementTypeApplication" visible="true">' +
  content + '</XCUIElementTypeApplication>';
const keyboardNode = '<XCUIElementTypeKeyboard type="XCUIElementTypeKeyboard" visible="true"/>';

async function phone(t, platform, state) {
  const dispatches = [];
  let reported;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/source')) {
      assert.equal(platform, 'ios');
      assert.equal(options.method, 'GET');
      return Response.json({ value: state.native?.() ?? appSource(reported ? keyboardNode : '') });
    }
    const data = JSON.parse(options.body);
    if (url.endsWith('/session')) return Response.json({ value: { sessionId: 'fixture' } });
    if (data.script === 'mobile: isLocked') return Response.json({ value: state.locked });
    if (data.script === 'mobile: isKeyboardShown') {
      reported = state.keyboard();
      return Response.json({ value: reported });
    }
    if (data.script === 'mobile: getCurrentPackage') return Response.json({ value: state.app });
    if (data.script === 'mobile: activeAppInfo') return Response.json({ value: { bundleId: state.app } });
    if (data.script === 'mobile: pressKey' || data.script === 'mobile: keys') {
      state.keys.push(data);
      return Response.json({ value: state.keyResponse ?? null });
    }
    if (data.script === 'mobile: pressButton') {
      assert.equal(platform, 'ios');
      assert.deepEqual(data.args, [{ name: 'home' }]);
      state.pressed = true;
    } else if (url.endsWith('/actions')) {
      assert.equal(platform, 'android');
      const moves = data.actions[0].actions.filter(action => action.type === 'pointerMove');
      assert.deepEqual(moves.map(({ x, y }) => [x, y]), [[50, 180], [50, 50]]);
      state.policy = unlocked;
      state.locked = false;
      state.view = { app: 'example.app', controls: [] };
    } else assert.fail('Unexpected command ' + url);
    return Response.json({ value: null });
  });
  const device = await WebDriver.open(platform, 'fixture', async (kind, perform, verify) => {
    dispatches.push(kind);
    await perform();
    assert.equal(typeof verify, 'function');
  }, 'foreground');
  t.mock.method(device, 'snapshot', async () => state.view);
  t.mock.method(device, 'screenShell', async (...args) => {
    assert.equal(platform, 'android');
    switch (args.join(' ')) {
      case 'dumpsys window policy': return state.policy;
      case 'dumpsys power': return 'mWakefulness=' + state.power;
      case 'dumpsys input_method': return state.native?.() ?? 'mInputShown=' + reported + ' mIsInputViewShown=' + reported;
      case 'input keyevent KEYCODE_WAKEUP': state.power = 'Awake'; return '';
      default: assert.fail('Unexpected Android input');
    }
  });
  return { device, dispatches };
}

test('Android wakes once, swipes only a plain system keyguard and verifies a fresh foreground', async t => {
  const state = { power: 'Dozing', locked: true, policy: locked, view: androidView };
  const { device, dispatches } = await phone(t, 'android', state);
  const signal = new AbortController().signal;
  assert.deepEqual(await device.screen.getLockState(), { power: 'asleep', lock: 'swipe' });
  assert.equal((await ensureDeviceReady(device, signal)).app, 'example.app');
  assert.deepEqual(await device.screen.getLockState(), { power: 'awake', lock: 'unlocked' });
  await ensureDeviceReady(device, signal);
  assert.deepEqual(dispatches, ['wakeScreen', 'dismissLockScreen']);
});

test('Android never swipes an ambiguous, secure, obscured or stale keyguard', async t => {
  const state = { power: 'Awake', locked: true, view: androidView };
  const { device, dispatches } = await phone(t, 'android', state);
  for (const policy of [locked.replace('secure=false', 'secure=true'), locked.replace('mSimSecure=false', 'mSimSecure=true')]) {
    state.policy = policy;
    await assert.rejects(device.screen.wakeScreen(), /DEVICE_AUTH_REQUIRED/);
    await assert.rejects(device.screen.dismissLockScreen(), /DEVICE_AUTH_REQUIRED/);
  }
  for (const policy of [
    '', 'secure=false', locked.replace('secure=false', 'secure=unknown'),
    unlocked.replace('showing=false', 'showing=true'), locked.replace('showing=true', 'showing=false'),
    locked.replace('occluded=false', 'occluded=true'), locked.replace('currentUser=0', 'currentUser=2'),
    locked.replace('mSimSecure=false', 'mSimSecure=unavailable'), locked + '\n' + locked,
  ]) {
    state.policy = policy;
    await assert.rejects(device.screen.dismissLockScreen(), /DEVICE_LOCKED/);
  }
  state.policy = locked;
  for (const view of [
    { ...androidView, app: 'other.app' }, { ...androidView, controls: [] },
    ...[{ secret: true }, { role: 'Dialog' }, { id: 'keyguard_pin_view' }].map(c =>
      ({ ...androidView, controls: [...androidView.controls, c] })),
  ]) {
    state.view = view;
    await assert.rejects(device.screen.dismissLockScreen(), /DEVICE_LOCKED/);
  }
  state.view = androidView;
  state.policy = unlocked;
  await device.screen.dismissLockScreen();
  await assert.rejects(device.screen.wakeScreen(AbortSignal.abort(Error('CANCELLED'))), /CANCELLED/);
  assert.deepEqual(dispatches, []);
});

test('iOS lock state stays read-only on a locked device or malformed WDA reply', async t => {
  const state = { locked: true, view: springboard };
  const { device, dispatches } = await phone(t, 'ios', state);
  assert.deepEqual(await device.screen.getLockState(), { power: 'unknown', lock: 'authentication' });
  await assert.rejects(ensureDeviceReady(device, new AbortController().signal), /DEVICE_AUTH_REQUIRED/);
  await assert.rejects(device.goHome(), /DEVICE_LOCKED/);
  state.locked = 'false';
  assert.equal((await device.screen.getLockState()).lock, 'unknown');
  await assert.rejects(device.goHome(), /DEVICE_LOCKED/);
  assert.deepEqual(dispatches, []);
});

test('iOS Home requires an unlocked SpringBoard with visible app icons', async t => {
  const state = { locked: false, view: springboard };
  const { device, dispatches } = await phone(t, 'ios', state);
  assert.equal(await device.goHome(), 'com.apple.springboard');
  assert.equal(state.pressed, true);
  assert.equal(device.snapshot.mock.callCount(), 2);
  state.view = { ...springboard, controls: [...springboard.controls, { id: 'LockScreen' }] };
  await assert.rejects(device.goHome(), /DEVICE_LOCKED/);
  let reads = 0;
  device.snapshot.mock.mockImplementation(async () => ++reads === 1 ? { ...springboard, controls: [] } : springboard);
  assert.equal(await device.goHome(), 'com.apple.springboard');
  assert.equal(reads, 3);
  assert.deepEqual(dispatches, ['goHome', 'goHome', 'goHome']);
});

for (const platform of ['android', 'ios']) {
  test(platform + ' checks native keyboard evidence before sending Escape and when verifying success', async t => {
    const state = { app: 'example.editor', keyboard: () => false, keys: [] };
    const { device, dispatches } = await phone(t, platform, state);
    const visible = platform === 'ios' ? appSource(keyboardNode) : 'mInputShown=true mIsInputViewShown=true';
    for (const dump of platform === 'ios'
      ? [visible, '<AppiumAUT/>', '<invalid', appSource('<key type="XCUIElementTypeKeyboard"/>')]
      : [visible, '', 'mIsInputViewShown=false', 'mInputShown=false mInputShown=true']) {
      state.native = () => dump;
      await assert.rejects(device.dismissKeyboard(), /KEYBOARD_UNAVAILABLE/);
    }
    state.native = () => platform === 'ios' ? appSource('') :
      'mInputShown=false mIsInputViewShown=true mDecorViewVisible=false';
    await device.dismissKeyboard();
    state.keyboard = () => true;
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_UNAVAILABLE/);
    state.native = () => platform === 'ios'
      ? appSource(keyboardNode + '<field type="XCUIElementTypeSecureTextField" visible="true"/>')
      : 'mInputShown=true mIsInputViewShown=false';
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_UNAVAILABLE/);
    assert.deepEqual(dispatches, []);
    state.native = () => visible;
    state.keyboard = () => !state.keys.length;
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_DISMISS_UNVERIFIED/);
    assert.equal(state.keys.length, 1);
  });

  test(platform + ' dismisses only a visible keyboard and retries only verification', async t => {
    const state = { app: 'example.editor', keyboard: () => false, keys: [] };
    const { device, dispatches } = await phone(t, platform, state);
    await device.dismissKeyboard();
    state.keyboard = () => 'true';
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_UNAVAILABLE/);
    assert.deepEqual(dispatches, []);
    let count = 0;
    state.keyboard = () => ++count < 3;
    await device.dismissKeyboard();
    assert.equal(count, 3);
    assert.deepEqual(dispatches, ['dismissKeyboard']);
    assert.deepEqual(state.keys, [platform === 'android'
      ? { script: 'mobile: pressKey', args: [{ keycode: 111 }] }
      : { script: 'mobile: keys', args: [{ keys: ['XCUIKeyboardKeyEscape'] }] }]);
  });

  test(platform + ' never uses Back or Done when keyboard dismissal fails', async t => {
    const state = { app: 'example.editor', keyboard: () => true, keys: [] };
    const { device, dispatches } = await phone(t, platform, state);
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_DISMISS_UNVERIFIED/);
    assert.deepEqual(dispatches, ['dismissKeyboard']);
    assert.equal(state.keys.length, 1);
    state.keyboard = () => { state.app = 'other.app'; return true; };
    await assert.rejects(device.dismissKeyboard(), /STALE_OBSERVATION/);
    const controller = new AbortController();
    state.keyboard = () => { controller.abort(Error('CANCELLED')); return true; };
    await assert.rejects(device.dismissKeyboard(controller.signal), /CANCELLED/);
    assert.equal(state.keys.length, 1);
    state.keyboard = () => true;
    state.keyResponse = { error: 'unsupported operation' };
    await assert.rejects(device.dismissKeyboard(), /KEYBOARD_UNAVAILABLE/);
    assert.equal(state.keys.length, 2);
  });
}
