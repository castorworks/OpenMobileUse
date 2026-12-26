import assert from 'node:assert/strict';
import test from 'node:test';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';
import { AndroidAdapter } from '../../../dist/devices/android/adapter.js';
import { appLookup } from '../../../dist/skills/application.js';

const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const app = 'example.editor';
const protocolError = (error) => ({ error, message: 'Remote response' });

async function device(t, platform, responds) {
  const ios = platform === 'ios';
  const control = {
    id: 'query',
    role: ios ? 'XCUIElementTypeTextField' : 'android.widget.EditText',
    labels: ['Query'],
    bounds: { x: 1, y: 2, width: 20, height: 10 },
    focused: true,
    enabled: true,
    editable: true,
    secret: false,
    value: '',
  };
  const view = { app, window: ios ? app : 'main', controls: [control] };
  const dispatches = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname.replace(/^.*\/session\/test/, '');
    const data = options.body && JSON.parse(options.body);
    const command = data?.script ?? path;
    let value = responds(command, data);
    if (value === undefined) {
      if (path.endsWith('/session')) value = { sessionId: 'test' };
      else if (path === '/elements') value = [{ [elementKey]: 'handle' }];
      else if (command === 'mobile: activeAppInfo') value = { bundleId: app };
      else if (command === 'mobile: getCurrentPackage') value = app;
      else if (command === 'mobile: isLocked') value = false;
      else if (path.endsWith('/placeholderValue')) value = null;
      else if (path.endsWith('/showing-hint')) value = 'false';
      else assert.fail('Unexpected Appium command ' + command);
    }
    return Response.json({ value }, { status: value?.error ? 404 : 200 });
  });
  const phone = await WebDriver.open(
    platform,
    'device',
    async (kind, act) => {
      dispatches.push(kind);
      await act();
    },
    'foreground',
  );
  if (!ios) t.mock.method(phone, 'screenShell', async () => '');
  const input = () =>
    phone.perform({ kind: 'input', selector: { id: 'query' }, text: 'X', replace: true }, view, control);
  return { phone, control, view, input, dispatches };
}

test('element lookup and value reads recognize WebDriver target loss before dispatch', async (t) => {
  let response = 'stale element reference';
  const d = await device(t, 'ios', (command) => {
    if (command === '/elements' && response === 'stale element reference') return protocolError(response);
    if (command.endsWith('/attribute/value')) return protocolError(response);
  });
  await assert.rejects(d.input(), { message: 'STALE_OBSERVATION' });
  response = 'no such element';
  await assert.rejects(d.input(), { message: 'STALE_OBSERVATION' });
  response = 'invalid session id';
  await assert.rejects(d.input(), { message: 'Appium: Remote response' });
  assert.deepEqual(d.dispatches, []);
});

test('foreground reads distinguish missing windows from invalid sessions', async (t) => {
  let response = protocolError('no such window');
  const d = await device(t, 'android', (command) => {
    if (command === 'mobile: getCurrentPackage') return response;
  });
  await assert.rejects(d.phone.snapshot(), { message: 'FOREGROUND_APP_UNAVAILABLE' });
  response = '';
  await assert.rejects(d.phone.snapshot(), { message: 'FOREGROUND_APP_UNAVAILABLE' });
  response = protocolError('invalid session id');
  await assert.rejects(d.phone.snapshot(), { message: 'Appium: Remote response' });
});

for (const platform of ['android', 'ios']) {
  test(platform + ' foreground session reads lock state without attempting to unlock', async (t) => {
    let locked = true;
    const d = await device(t, platform, (command, data) => {
      if (command.endsWith('/session'))
        assert.equal(data.capabilities.alwaysMatch['appium:skipUnlock'], platform === 'android' ? true : undefined);
      if (command === 'mobile: isLocked') return locked;
    });
    assert.equal(await d.phone.isLocked(), true);
    locked = false;
    assert.equal(await d.phone.isLocked(), false);
    locked = 'false';
    await assert.rejects(d.phone.isLocked(), /LOCK_STATE_UNAVAILABLE/);
    assert.deepEqual(d.dispatches, []);
  });
}

test('iOS lists system and user apps, preferring display names over bundle names', async (t) => {
  const d = await device(t, 'ios', (command, data) => {
    if (command !== 'mobile: listApps') return;
    assert.deepEqual(data.args, [{
      applicationType: 'Any',
      returnAttributes: ['CFBundleIdentifier', 'CFBundleDisplayName', 'CFBundleName'],
    }]);
    return {
      'example.browser': { CFBundleDisplayName: ' 浏览器 ', CFBundleName: 'Browser' },
      'com.apple.Maps': { CFBundleName: 'Maps' },
      'example.game': {},
      'bad id': { CFBundleName: 'Not an identifier' },
    };
  });
  assert.deepEqual(await d.phone.listApps(), [
    { id: 'example.browser', name: '浏览器' }, { id: 'com.apple.Maps', name: 'Maps' }, { id: 'example.game' },
  ]);
  assert.deepEqual(d.dispatches, []);
});

test('Android reads the current user package list in current and legacy driver formats', async (t) => {
  let reply = { 'example.app': { packageName: 'example.app', versionCode: 2 }, 'unsafe;id': {} };
  let reportedUser = '10';
  t.mock.method(AndroidAdapter.prototype, 'shell', async (args) => {
    assert.deepEqual(args, ['am', 'get-current-user']);
    return reportedUser;
  });
  const d = await device(t, 'android', (command, data) => {
    if (command !== 'mobile: listApps') return;
    assert.deepEqual(data.args, [{ user: reportedUser || 'current' }]);
    return reply;
  });
  assert.deepEqual(await d.phone.listApps(), [{ id: 'example.app' }]);
  reply = ['example.app', 'example.app', 'unsafe;id'];
  assert.deepEqual(await d.phone.listApps(), [{ id: 'example.app' }]);
  reportedUser = '';
  assert.deepEqual(await d.phone.listApps(), [{ id: 'example.app' }]);
  reply = null;
  await assert.rejects(d.phone.listApps(), /APP_LIST_UNAVAILABLE/);
  assert.deepEqual(d.dispatches, []);
});

test('Android looks up literal launcher names per user and locale, only for installed packages', async t => {
  let user = '10', locale = 'zh-CN', scans = 0;
  const item = (i, id, label) => [
    '  Activity #' + i + ':', '    ActivityInfo:', '      packageName=' + id,
    '      labelRes=0x0 nonLocalizedLabel=' + label + ' icon=0x1',
    '      ApplicationInfo:', '        packageName=' + id,
  ].join('\r\n');
  t.mock.method(AndroidAdapter.prototype, 'shell', async args => {
    if (args[0] === 'am') return user;
    if (args[0] === 'settings') {
      assert.deepEqual(args, ['settings', '--user', user, 'get', 'system', 'system_locales']);
      return locale;
    }
    assert.deepEqual(args, ['cmd', 'package', 'query-activities', '--user', user,
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']);
    scans++;
    if (user === '12') throw Error('unsupported');
    const label = locale === 'zh-CN' ? '阅读器' : 'Book Reader';
    return [item(0, 'example.reader', label), item(1, 'example.reader', label),
      item(2, 'other.reader', user === '11' ? label : 'null'), item(3, 'absent.reader', label),
      item(4, 'example.multi', label), item(5, 'example.multi', '另一个名称')].join('\r\n');
  });
  const { phone, dispatches } = await device(t, 'android', (command, data) => {
    if (command !== 'mobile: listApps') return;
    assert.deepEqual(data.args, [{ user }]);
    return Object.fromEntries(['example.reader', 'other.reader', 'example.multi', 'com.tencent.mm']
      .map(packageName => [packageName, { packageName, versionCode: 2 }]));
  });
  const lookup = () => appLookup(phone, 'android', AbortSignal.timeout(1000));
  const initial = lookup();
  assert.equal(await initial.byId('example.reader'), 'example.reader');
  assert.equal(scans, 0);
  assert.deepEqual(await initial.byName('阅读器'), ['example.reader']);
  assert.deepEqual(await lookup().byName('阅读器'), ['example.reader']);
  assert.equal(scans, 1);
  locale = 'en-US';
  assert.deepEqual(await lookup().byName('book reader'), ['example.reader']);
  user = '11';
  assert.deepEqual(await lookup().byName('Book Reader'), ['example.reader', 'other.reader']);
  assert.equal(scans, 3);
  user = '12';
  const fallback = lookup();
  assert.deepEqual(await fallback.byName('Book Reader'), []);
  assert.deepEqual(await fallback.byName('微信'), ['com.tencent.mm']);
  assert.equal(await fallback.byId('example.reader'), 'example.reader');
  assert.deepEqual(dispatches, []);
});

test('iOS requests explicit hit testing for foreground snapshots', async (t) => {
  const d = await device(t, 'ios', (command, data) => {
    if (command.endsWith('/session')) {
      assert.equal(data.capabilities.alwaysMatch['appium:settings'].includeHittableInPageSource, true);
      return { sessionId: 'test' };
    }
    if (command === '/rotation') return { z: 0 };
    if (command === '/window/rect') return { width: 100, height: 200 };
    if (command === '/source') return `<XCUIElementTypeButton type="XCUIElementTypeButton"
      x="5" y="5" width="10" height="10" enabled="true" visible="true" hittable="true"/>`;
  });
  const [button] = (await d.phone.snapshot()).controls;
  assert.equal(button.role, 'XCUIElementTypeButton');
  assert.equal(button.clickable, true);
});

test('Android rechecks autofill after the confirmed focus tap', async (t) => {
  let text = '';
  const d = await device(t, 'android', (command) => {
    if (command.endsWith('/attribute/text')) return text;
    if (command.endsWith('/click')) {
      text = 'autofilled';
      return null;
    }
  });
  d.control.focused = false;
  await assert.rejects(d.input(), { message: 'STALE_OBSERVATION' });
  assert.deepEqual(d.dispatches, ['tap']);
});

test('Android does not write to an empty editor replaced during the focus tap', async t => {
  let tapped = false;
  const d = await device(t, 'android', command => {
    if (command.endsWith('/attribute/text')) return '';
    if (command.endsWith('/click')) { tapped = true; return null; }
    if (tapped && command === '/elements') return [{ [elementKey]: 'replacement' }];
  });
  d.control.focused = false;
  await assert.rejects(d.input(), /STALE_OBSERVATION/);
  assert.deepEqual(d.dispatches, ['tap']);
});

test('Android stops before editing if the device locks after a focus tap', async t => {
  const d = await device(t, 'android', command => {
    if (command.endsWith('/attribute/text')) return '';
    if (command.endsWith('/click')) return null;
    if (command === 'mobile: isLocked') return true;
  });
  d.control.focused = false;
  await assert.rejects(d.input(), /DEVICE_LOCKED/);
  assert.deepEqual(d.dispatches, ['tap']);
});

test('iOS does not type after a cancellation during field clearing', async t => {
  const controller = new AbortController();
  const writes = [];
  const d = await device(t, 'ios', command => {
    if (command.endsWith('/attribute/value')) return 'old';
    if (command.endsWith('/clear')) controller.abort();
    if (/\/(clear|value)$/.test(command)) { writes.push(command); return null; }
  });
  d.control.value = 'old';
  await assert.rejects(d.phone.perform({ kind: 'input', selector: { id: 'query' }, text: 'X', replace: true },
    d.view, d.control, controller.signal), /TEXT_DRIVER_ERROR/);
  assert.deepEqual(writes, ['/element/handle/clear']);
});

for (const platform of ['android', 'ios']) {
  test(platform + ' can verify an input on a refreshed tree without sending it twice', async (t) => {
    const writes = [];
    const d = await device(t, platform, (command) => {
      if (/\/attribute\/(value|text)$/.test(command))
        return writes.length ? protocolError('stale element reference') : '';
      if (command === 'mobile: replaceElementValue' || /\/(clear|value)$/.test(command)) {
        writes.push(command);
        return null;
      }
    });
    let refreshed = 0;
    d.phone.snapshot = async () => {
      refreshed++;
      if (refreshed === 1) throw Error('STALE_OBSERVATION');
      return { ...d.view, controls: [{ ...d.control, value: 'X' }] };
    };
    await d.input();
    assert.equal(refreshed, 2);
    assert.deepEqual(d.dispatches, ['input']);
    assert.deepEqual(
      writes,
      platform === 'ios' ? ['/element/handle/value'] : ['mobile: replaceElementValue'],
    );
  });
}

test('a lost reference after writing cannot verify a matching field in a different window', async (t) => {
  let writes = 0;
  const d = await device(t, 'android', (command) => {
    if (command.endsWith('/attribute/text')) return writes ? protocolError('no such element') : '';
    if (command === 'mobile: replaceElementValue') {
      writes++;
      return null;
    }
  });
  d.phone.snapshot = async () => ({
    ...d.view,
    window: 'other',
    controls: [{ ...d.control, value: 'X' }],
  });
  await assert.rejects(d.input(), { message: 'INPUT_NOT_VERIFIED' });
  assert.equal(writes, 1);
});

test('a stale reply to the iOS clear command stays inside the input dispatch', async (t) => {
  const d = await device(t, 'ios', (command) => {
    if (command.endsWith('/attribute/value')) return 'old';
    if (command.endsWith('/clear')) return protocolError('stale element reference');
  });
  d.control.value = 'old';
  await assert.rejects(d.input(), { message: 'TEXT_DRIVER_ERROR' });
  assert.deepEqual(d.dispatches, ['input']);
});
