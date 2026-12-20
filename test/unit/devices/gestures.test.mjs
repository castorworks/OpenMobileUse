import assert from 'node:assert/strict';
import test from 'node:test';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';
import { Harmony } from '../../../dist/devices/harmony/driver.js';

const view = { width: 1001, height: 2001, controls: [] };
const point = { x: 0.25, y: 0.5 };
const longPress = { kind: 'longPress', point, duration: 800 };
const doubleTap = { kind: 'doubleTap', point };
const drag = { kind: 'drag', from: point, to: { x: 0.85, y: 0.5 }, duration: 600 };
const swipe = { ...drag, kind: 'swipe' };

async function fixture(t, platform, lostReply = false) {
  const writes = [], dispatches = [];
  const verify = async () => false;
  async function dispatch(kind, perform, check) {
    assert.equal(check, verify);
    dispatches.push(kind);
    await perform();
  }
  async function open() {
    if (platform === 'harmony') {
      const phone = new Harmony('mock', dispatch);
      t.mock.method(phone, 'shell', async (...args) => {
        writes.push(args);
        if (lostReply) throw Error('lost reply');
        return 'No Error';
      });
      return phone;
    }
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(options.method, 'POST');
      if (url.endsWith('/session')) return Response.json({ value: { sessionId: 'mock' } });
      if (url.endsWith('/session/mock/execute/sync')) {
        writes.push(JSON.parse(options.body));
        return Response.json({ value: null });
      }
      assert.ok(url.endsWith('/session/mock/actions'));
      const { actions } = JSON.parse(options.body);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].type, 'pointer');
      assert.equal(actions[0].parameters.pointerType, 'touch');
      writes.push(actions[0].actions);
      if (lostReply) throw Error('lost reply');
      return Response.json({ value: null });
    });
    return WebDriver.open(platform, 'mock', dispatch, 'foreground');
  }
  const device = await open();
  return {
    writes, dispatches,
    perform: (step, signal) => device.perform(step, view, undefined, signal, verify),
  };
}

for (const platform of ['android', 'ios', 'harmony']) {
  test(platform + ' requests the app switcher once without closing an application', async t => {
    const { perform, writes, dispatches } = await fixture(t, platform);
    await perform({ kind: 'recentApps' });
    assert.deepEqual(dispatches, ['recentApps']);
    if (platform === 'android') assert.deepEqual(writes, [{ script: 'mobile: pressKey', args: [{ keycode: 187 }] }]);
    else if (platform === 'harmony') assert.deepEqual(writes, [['uitest', 'uiInput', 'keyEvent', '2210']]);
    else {
      assert.equal(writes.length, 1);
      assert.equal(writes[0][0].y, 2000);
      assert.ok(writes[0][2].y < 1100);
      assert.deepEqual(writes[0].slice(-2), [{ type: 'pause', duration: 550 }, { type: 'pointerUp', button: 0 }]);
    }
  });
  test(platform + ' sends each gesture as one journaled command on the displayed coordinates', async t => {
    const { perform, writes, dispatches } = await fixture(t, platform);
    for (const step of [longPress, doubleTap, drag, swipe]) await perform(step);
    assert.deepEqual(dispatches, ['longPress', 'doubleTap', 'drag', 'swipe']);
    if (platform === 'harmony') {
      assert.deepEqual(writes, [
        ['uitest', 'uiInput', 'longClick', '250', '1000'],
        ['uitest', 'uiInput', 'doubleClick', '250', '1000'],
        ['uitest', 'uiInput', 'drag', '250', '1000', '850', '1000', '1000'],
        ['uitest', 'uiInput', 'swipe', '250', '1000', '850', '1000', '1000'],
      ]);
    } else {
      const start = { type: 'pointerMove', duration: 0, origin: 'viewport', x: 250, y: 1000 };
      const end = { ...start, duration: 600, x: 850 };
      const down = { type: 'pointerDown', button: 0 }, up = { type: 'pointerUp', button: 0 };
      const pause = duration => ({ type: 'pause', duration });
      assert.deepEqual(writes, [
        [start, down, pause(800), up],
        [start, down, pause(70), up, pause(90), down, pause(70), up],
        [start, down, pause(800), end, up],
        [start, down, end, up],
      ]);
    }
  });

  test(platform + ' rejects cancelled or pixel-collapsed gestures before dispatch', async t => {
    const { perform, writes, dispatches } = await fixture(t, platform);
    for (const step of [longPress, doubleTap, drag, swipe])
      await assert.rejects(perform(step, AbortSignal.abort()), { name: 'AbortError' });
    for (const step of [drag, swipe])
      await assert.rejects(perform({ ...step, to: { ...point, x: 0.2501 } }), /INVALID_SWIPE/);
    assert.deepEqual(dispatches, []);
    assert.deepEqual(writes, []);
  });

  test(platform + ' never resends a double tap after losing the reply', async t => {
    const { perform, writes, dispatches } = await fixture(t, platform, true);
    await assert.rejects(perform(doubleTap), /lost reply/);
    assert.deepEqual(dispatches, ['doubleTap']);
    assert.equal(writes.length, 1);
  });
}

test('Harmony bounds the native drag velocity on short and fast movements', async t => {
  const { perform, writes } = await fixture(t, 'harmony');
  await perform({ ...drag, to: { ...point, x: 0.251 } });
  await perform({ ...drag, duration: 10 });
  assert.deepEqual(writes.map(args => args.at(-1)), ['200', '40000']);
});
