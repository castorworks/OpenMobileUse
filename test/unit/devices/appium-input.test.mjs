import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordStep } from '../../../dist/automation/recording/step.js';
import { compileStep, executeStep, guardObservation } from '../../../dist/execution/steps.js';
import { WebDriver } from '../../../dist/devices/appium/webdriver.js';
import { pending, withDevice } from '../../../dist/devices/session.js';
import { resolveControl, screenAvailable, uniqueSelector } from '../../../dist/execution/step-model.js';
import { layoutTree, nodeXPath, parseXmlLayout, xmlControls } from '../../../dist/perception/layout/native.js';

const app = 'example.search';
const element = handle => ({ 'element-6066-11e4-a52e-4f735466cecf': handle });
const appium = createRequire(createRequire(import.meta.url).resolve('appium-uiautomator2-driver/package.json'));
const { select } = createRequire(appium.resolve('appium-chromedriver/package.json'))('xpath');
const android = (attrs, role = 'android.view.View') =>
  `<node package="${app}" class="${role}" bounds="[10,20][250,60]" ${attrs}/>`;
const ios = (attrs, type = 'SearchField') =>
  `<XCUIElementType${type} type="XCUIElementType${type}" visible="true" x="10" y="20" width="240" height="40" ${attrs}/>`;

function view(platform, nodes) {
  const layout = '<root>' + nodes.join('') + '</root>';
  return { app, width: 320, height: 640, layout, controls: xmlControls(platform, layout, app, 320, 640) };
}

test('Android uses native write evidence, never focus, search labels or keyboard keys alone', () => {
  const page = view('android', [
    android('actions="ACTION_FOCUS,ACTION_SET_TEXT,ACTION_CLICK"'),
    android('input-type="524289" focusable="true"', 'example.SearchAutoComplete'),
    android('editable="true" actions="ACTION_FOCUS"'),
    android('actions="ACTION_CLICK"', 'android.widget.EditText'),
    android('text="搜索" focused="true" clickable="true"'),
    android('text-entry-key="true" actions="ACTION_SET_TEXT"'),
    android('editable="false" actions="ACTION_SET_TEXT"'),
    android('input-type="1" focused="true" actions="ACTION_CLICK,ACTION_SET_TEXT_SELECTION"'),
    android('input-type="0" focused="true"'),
    android('input-type="1"'),
  ]);
  assert.deepEqual(page.controls.map(c => c.editable),
    [true, true, true, true, false, false, false, false, false, false]);
  assert.throws(() => resolveControl(page, {}, true), /NO_FOCUSED_FIELD/);
});

test('Android live XPath rechecks editor evidence and password bits after a view replacement', () => {
  for (const role of ['android.widget.EditText', 'android.view.View']) {
    const [field] = view('android', [android('actions="ACTION_SET_TEXT"', role)]).controls;
    const query = nodeXPath('android', app, field);
    const hits = attrs => select(query, parseXmlLayout(android(attrs, role))).length;
    assert.equal(hits('actions="ACTION_FOCUS, ACTION_SET_TEXT"'), 1);
    assert.equal(hits('editable="true" input-type="unknown"'), 1);
    assert.equal(hits('focusable="true" input-type="524289"'), 1);
    assert.equal(hits('focused="true"'), role === 'android.widget.EditText' ? 1 : 0);
    assert.equal(hits('actions="ACTION_CLICK,ACTION_SET_TEXT_SELECTION" focused="true" input-type="1"'),
      role === 'android.widget.EditText' ? 1 : 0);
    for (const type of [0x81, 0x91, 0xe1, 0x12, 0x80081, 0x91 - 4096])
      assert.equal(hits(`actions="ACTION_SET_TEXT" input-type="${type}"`), 0, 'input-type ' + type);
    for (const flag of ['password="true"', 'enabled="false"', 'displayed="false"', 'editable="false"', 'text-entry-key="true"'])
      assert.equal(hits('actions="ACTION_SET_TEXT" ' + flag), 0, flag);
    const protectedChild = '<node password="true">' + android('actions="ACTION_SET_TEXT"', role) + '</node>';
    assert.equal(select(query, parseXmlLayout(protectedChild)).length, 0);
  }
});

test('iOS accepts only WDA text roles and keeps placeholders separate from actual text', () => {
  const page = view('ios', ['TextField', 'TextView', 'SearchField', 'Other', 'StaticText', 'Keyboard']
    .map(role => ios('placeholderValue="搜索" value="搜索" focused="true"', role)));
  assert.deepEqual(page.controls.map(c => c.editable), [true, true, true, false, false, false]);
  assert.deepEqual(page.controls.map(c => c.value), ['', '', '', undefined, undefined, undefined]);
  const query = nodeXPath('ios', app, page.controls[0]);
  const editor = ios('placeholderValue="搜索"', 'TextField');
  assert.equal(select(query, parseXmlLayout(editor)).length, 1);
  const protectedChild = '<node type="XCUIElementTypeSecureTextField">' + editor + '</node>';
  assert.equal(select(query, parseXmlLayout(protectedChild)).length, 0);
});

test('password metadata overrides ACTION_SET_TEXT and secure fields do not supply labels or result evidence', () => {
  const pages = [
    ...[0x81, 0x91, 0xe1, 0x12, 0x80081].map(type => view('android', [
      android(`input-type="${type}" actions="ACTION_SET_TEXT" text="private"`),
    ])),
    view('android', [android('editable="true" password="true" text="private"')]),
    view('ios', [ios('name="private" label="private" value="private"', 'SecureTextField')
      .replace('/>', '>' + ios('label="private"', 'StaticText') + '</XCUIElementTypeSecureTextField>')]),
  ];
  for (const page of pages) {
    const [field] = page.controls;
    assert.ok(field.secret && !field.editable);
    assert.equal(field.value, undefined);
    assert.deepEqual(field.labels, []);
    assert.ok(!JSON.stringify(page.controls).includes('private'));
    assert.deepEqual(layoutTree(page).children, []);
    assert.throws(() => screenAvailable(page), /SENSITIVE_OR_BLOCKED_SCREEN/);
  }
});

async function editor(t, platform, hint = '搜索商家', dispatch = async (_, act) => act()) {
  const state = { app, value: '', name: '', handle: 'query', writes: [], commands: [],
    activeRole: 'XCUIElementTypeSearchField', stale: false };
  const layout = () => view(platform, [platform === 'ios'
    ? ios(`name="${state.name}" placeholderValue="${hint}" value="${state.value || hint}"`)
    : android(`hint="${hint}" text="${state.value || hint}" showing-hint="${!state.value}"
        focused="true" actions="ACTION_FOCUS,ACTION_SET_TEXT"`)]).layout;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname.replace(/^.*\/session\/test/, '');
    const body = options.body && JSON.parse(options.body);
    const result = value => Response.json({ value });
    const handle = /^\/element\/([^/]+)\//.exec(path)?.[1];
    if (/\/element\/[^/]+\/(clear|value)$/.test(path) || body?.script === 'mobile: replaceElementValue')
      state.commands.push(body?.script || path);
    if (handle && handle !== state.handle && handle !== state.activeHandle)
      return result({ error: 'stale element reference' });
    switch (body?.script || path.replace(/^\/element\/[^/]+\//, '/element/query/')) {
      case '/session':
        if (platform === 'android')
          assert.equal(body.capabilities.alwaysMatch['appium:settings[includeA11yActionsInPageSource]'], true);
        return result({ sessionId: 'test' });
      case '/source': return result(state.layout ?? layout());
      case '/rotation': return result({ z: 0 });
      case '/window/rect': return result({ width: 320, height: 640 });
      case 'mobile: activeAppInfo': return result({ bundleId: state.app });
      case 'mobile: getCurrentPackage': return result(app);
      case 'mobile: getCurrentActivity': return result('search');
      case 'mobile: isLocked': return result(false);
      case '/element/active': return result(element(state.activeHandle || state.handle));
      case '/element/query/attribute/type': return result(state.activeRole);
      case '/element/query/rect': return result({ x: 10, y: 20, width: 240, height: 40 });
      case '/elements': return result(select(body.value, parseXmlLayout(layout())).map(() => element(state.handle)));
      case '/element/query/attribute/showing-hint': return result(String(!state.value));
      case '/element/query/attribute/placeholderValue': return result(hint);
      case '/element/query/attribute/text':
      case '/element/query/attribute/value':
        if (state.stale && state.writes.length) return result({ error: 'stale element reference' });
        return result(state.liveValue || state.value || hint);
      case '/element/query/clear':
        state.value = '';
        state.afterClear?.();
        return result(null);
      case '/element/query/value':
      case 'mobile: replaceElementValue':
        state.value = body.args ? body.args[0].text : state.value + body.text;
        state.writes.push(state.value);
        return result(null);
      default: assert.fail('Unexpected driver request ' + path);
    }
  });
  const phone = await WebDriver.open(platform, 'test', dispatch, 'foreground');
  t.mock.method(phone.screen, 'getLockState', async () => ({ power: 'awake', lock: 'unlocked' }));
  return { phone, state };
}

async function replace(phone, text = '羊肉粉') {
  const before = await phone.snapshot();
  const field = resolveControl(before, {}, true);
  await phone.perform({ kind: 'input', selector: uniqueSelector(before, field) ?? {}, text, replace: true }, before, field);
}

test('Android replaces a non-empty field in a single command without clearing it first', async t => {
  const { phone, state } = await editor(t, 'android');
  state.value = '原查询';
  await replace(phone);
  assert.deepEqual(state.commands, ['mobile: replaceElementValue']);
  assert.deepEqual(state.writes, ['羊肉粉']);
});

test('iOS does not clear a verified empty field when replacing a placeholder', async t => {
  const { phone, state } = await editor(t, 'ios');
  await replace(phone, '');
  assert.deepEqual(state.commands, []);
  await replace(phone);
  assert.deepEqual(state.commands, ['/element/query/value']);
  assert.deepEqual(state.writes, ['羊肉粉']);
});

test('iOS only reports a single visible full-width system status bar to recognition', async t => {
  const { phone, state } = await editor(t, 'ios');
  const bar = '<XCUIElementTypeStatusBar type="XCUIElementTypeStatusBar" visible="true" x="0" y="0" width="320" height="20"/>';
  const height = async nodes => {
    state.layout = '<root>' + nodes + ios('placeholderValue="Search"') + '</root>';
    return (await phone.snapshot()).recognitionStatusBarHeight;
  };
  assert.equal(await height(bar), 20);
  for (const invalid of ['', bar + bar, bar.replace('true', 'false'), bar.replace('320', '319'),
    bar.replace('y="0"', 'y="1"'), bar.replaceAll('StatusBar', 'NavigationBar')])
    assert.equal(await height(invalid), undefined);
});

test('iOS reacquires the same named editor after clear and uses its new handle once', async t => {
  const { phone, state } = await editor(t, 'ios');
  state.name = 'searchInput';
  state.value = '原查询';
  state.afterClear = () => { state.handle = 'rebuilt'; };
  await replace(phone);
  assert.deepEqual(state.commands, ['/element/query/clear', '/element/rebuilt/value']);
  assert.deepEqual(state.writes, ['羊肉粉']);
});

test('iOS can replace an anonymous editor when the keyboard owner is unchanged, and clear without typing', async t => {
  const { phone, state } = await editor(t, 'ios', '');
  state.value = '原查询';
  await replace(phone);
  await replace(phone, '');
  assert.deepEqual(state.commands, ['/element/query/clear', '/element/query/value', '/element/query/clear']);
  assert.deepEqual(state.writes, ['羊肉粉']);
  assert.equal(state.value, '');
});

for (const [change, patch] of Object.entries({
  'autofill': { value: '自动填充' }, 'late autofill': { liveValue: '新的内容' },
  'another foreground app': { app: 'other.app' }, 'another active handle': { activeHandle: 'other' },
  'secure input': { activeRole: 'XCUIElementTypeSecureTextField' }, 'a different name': { name: 'other' },
  'an anonymous replacement': { handle: 'rebuilt' },
})) {
  test('iOS stops after clear on ' + change, async t => {
    const { phone, state } = await editor(t, 'ios');
    state.name = patch.handle ? '' : 'searchInput';
    state.value = '原查询';
    state.afterClear = () => Object.assign(state, patch);
    await assert.rejects(replace(phone), /FIELD_NOT_CLEARED/);
    assert.deepEqual(state.commands, ['/element/query/clear']);
  });
}

test('iOS leaves a partial clear pending even when autofill supplies the exact requested text', async t => {
  const previous = process.env.OMU_STATE_DIR;
  const root = await mkdtemp(join(tmpdir(), 'omu-ios-clear-'));
  process.env.OMU_STATE_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const target = { platform: 'ios', id: randomUUID() };
  await assert.rejects(withDevice(target, randomUUID(), async dispatch => {
    const { phone, state } = await editor(t, 'ios', '搜索商家', dispatch);
    state.value = '原查询';
    state.afterClear = () => { state.value = '羊肉粉'; };
    await replace(phone);
  }), /ACTION_OUTCOME_UNKNOWN: FIELD_NOT_CLEARED/);
  assert.deepEqual(pending(target).map(r => r.kind), ['input']);
});

for (const platform of ['ios', 'android']) {
  test(platform + ' fills a placeholder-only search field through live XPath, Unicode input and readback', async t => {
    const { phone, state } = await editor(t, platform);
    const before = await phone.snapshot();
    const field = resolveControl(before, {}, true);
    const selector = uniqueSelector(before, field);
    assert.equal(selector.label, '搜索商家');
    const command = { action: 'input', ...selector, text: '羊肉粉', replace: true };
    assert.deepEqual(recordStep(before, command, field).reading, { value: '' });
    const { step } = compileStep(command, platform);
    const identity = platform + ':test';
    const result = await executeStep(phone, identity, step, guardObservation(identity, before, step, screenAvailable));
    assert.equal(result.inputVerified, true);
    assert.deepEqual(state.writes, ['羊肉粉']);
    assert.equal(resolveControl(await phone.snapshot(), selector, true).value, '羊肉粉');
  });

  test(platform + ' confirms an anonymous editor after handle loss without repeating the write', async t => {
    const { phone, state } = await editor(t, platform, '');
    const before = await phone.snapshot();
    const field = resolveControl(before, {}, true);
    assert.ok(!field.id && !field.labels.length);
    state.stale = true;
    const reads = t.mock.method(phone, 'snapshot');
    await phone.perform({ kind: 'input', selector: { role: field.role }, text: '羊肉粉', replace: true }, before, field);
    assert.equal(reads.mock.callCount(), 1);
    assert.deepEqual(state.writes, ['羊肉粉']);
  });
}

test('lost handles cannot be verified by another window, echoed suggestion or moved anonymous editor', async t => {
  const { phone, state } = await editor(t, 'android');
  const before = await phone.snapshot();
  const field = resolveControl(before, {}, true);
  const selector = uniqueSelector(before, field);
  const written = { ...field, value: '羊肉粉' };
  const frames = [
    { ...before, window: 'other', controls: [written] },
    { ...before, controls: [field, { ...written, editable: false, labels: ['羊肉粉'] }] },
    { ...before, controls: [{ ...written, bounds: { ...field.bounds, y: 100 } }] },
  ];
  state.stale = true;
  t.mock.method(phone, 'snapshot', async () => frames.shift());
  await assert.rejects(phone.perform({ kind: 'input', selector, text: '羊肉粉', replace: true }, before, field),
    /INPUT_NOT_VERIFIED/);
  assert.equal(frames.length, 0);
  assert.deepEqual(state.writes, ['羊肉粉']);
});

test('iOS does not assign focus to an editor based only on an overlapping active element', async t => {
  const { phone, state } = await editor(t, 'ios');
  state.activeRole = 'XCUIElementTypeOther';
  const page = await phone.snapshot();
  assert.throws(() => resolveControl(page, {}, true), /NO_FOCUSED_FIELD/);
  state.activeRole = 'XCUIElementTypeSecureTextField';
  await assert.rejects(phone.snapshot(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(state.writes, []);
});
