import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { WebDriver } from '../../dist/devices/appium/webdriver.js';
import { AndroidAdapter } from '../../dist/devices/android/adapter.js';
import { AndroidHierarchy } from '../../dist/devices/android/visual.js';
import { executeStep } from '../../dist/execution/executor.js';
import { guardObservation } from '../../dist/execution/guards.js';
import { captureView } from '../../dist/perception/capture.js';
import { executeTextTarget } from '../../dist/perception/ocr/text.js';
import { androidWorkbench } from '../helpers/http-workbench.mjs';

const app = 'example.chat', identity = 'android:fixture';
const xml = '<hierarchy><node package="example.chat" class="Button" text="Search" bounds="[3,5][80,35]"/></hierarchy>';
const missingRoot = { error: 'unknown error',
  message: 'Timed out after 10121ms waiting for the root AccessibilityNodeInfo in the active window.' };
const dispatch = async (_kind, send) => send();

async function picture(left = 30, cursor = false) {
  const rect = (left, top, width, height) => ({ left, top,
    input: { create: { width, height, channels: 3, background: '#049750' } } });
  return sharp({ create: { width: 540, height: 1155, channels: 3, background: '#f7f7f7' } })
    .composite([rect(left, 220, 145, 47), ...(cursor ? [rect(71, 78, 2, 32)] : [])]).png().toBuffer();
}

async function fixture(t, packageName = app) {
  const transport = fetch, hierarchy = new AndroidHierarchy();
  const state = { source: missingRoot, sources: 0, image: await picture(), images: 0, commands: [],
    window: '.Search', owner: 'abc', actions: [], lock: 'unlocked', keyboard: 'mInputShown=false' };
  t.mock.method(AndroidAdapter.prototype, 'shell', async args => {
    state.commands.push(args.join(' '));
    switch (args.join(' ')) {
      case 'dumpsys power': return 'mWakefulness=Awake';
      case 'dumpsys window policy': return 'KeyguardServiceDelegate\nshowing=' +
        (state.lock === 'unlocked' ? 'false' : 'true') + '\nsecure=true';
      case 'dumpsys input_method': return state.keyboard;
      case 'dumpsys window': {
        const activity = state.window.startsWith('.') ? packageName + state.window : state.window;
        const title = 'Window{' + state.owner + ' u0 ' + packageName + '/' + activity + '}';
        return (state.policy ?? '') + 'mCurrentFocus=' + title + '\nWindow #0 ' + title + ':\n  mAttrs={fl=HARDWARE_ACCELERATED}';
      }
      default: assert.fail('unexpected shell operation');
    }
  });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = new URL(url).pathname;
    const body = opts.body && JSON.parse(opts.body);
    const reply = value => Response.json({ value }, { status: value?.error ? 500 : 200 });
    if (path === '/session') return reply({ sessionId: 'test' });
    if (path.endsWith('/rotation')) return reply({ z: 0 });
    if (path.endsWith('/window/rect')) return reply({ width: 1080, height: 2310 });
    if (body?.script === 'mobile: getCurrentPackage') return reply(packageName);
    if (body?.script === 'mobile: getCurrentActivity') return reply(state.window);
    if (body?.script === 'mobile: activeAppInfo') return reply({ bundleId: packageName });
    if (body?.script === 'mobile: isLocked') return reply(false);
    if (path.endsWith('/source')) { state.sources++; return reply(state.nextSource?.() ?? state.source); }
    if (path.endsWith('/screenshot')) {
      state.images++;
      state.onScreenshot?.();
      return reply(state.image.toString('base64'));
    }
    if (path.endsWith('/actions')) { state.actions.push(body.actions[0].actions); return reply(null); }
    assert.fail('unexpected WebDriver command ' + path);
  });
  const open = (platform = 'android', id = 'fixture') =>
    WebDriver.open(platform, id, dispatch, 'foreground', { androidHierarchy: hierarchy });
  return { phone: await open(), state, open, transport };
}

test('Android root timeout switches diagnosis, workbench and guarded pointer actions to screenshots', async t => {
  const { phone, state, transport } = await fixture(t);
  const { wb, id } = await androidWorkbench(t, phone, transport);
  const report = await wb.probe(id);
  assert.equal(report.controllable, true);
  assert.equal(report.visualFallback, true);
  assert.equal(report.probes.at(-1).ok, true);
  const { frame } = await wb.refresh(id);
  assert.equal(frame.visualFallback, true);
  assert.equal(frame.stable, true);
  assert.deepEqual(frame.controls, []);
  assert.ok(frame.observationId);
  assert.equal(frame.actionWidth, 1080);
  assert.equal(frame.width, 540);
  assert.equal(state.images, 3);
  state.image = await picture(30, true);
  const tap = await wb.action(id, { action: 'tap', x: 0.25, y: 0.75 }, frame.observationId);
  assert.equal(tap.result.status, 'succeeded');
  assert.equal(tap.result.visualFallback, true);
  assert.equal(tap.frame.visualFallback, true);
  const swipe = await wb.action(id, { action: 'swipe', fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.3 },
    tap.frame.observationId);
  assert.equal(swipe.result.status, 'succeeded');
  assert.equal(state.actions.length, 2);
  assert.equal(state.actions[0][0].x, 270);
  assert.equal(state.actions[0][0].y, 1732);
  assert.equal(state.actions[1].at(-2).y, 693);
  assert.equal(state.sources, 1);
  state.image = await picture(300);
  const stale = await wb.action(id, { action: 'tap', x: 0.25, y: 0.75 }, swipe.frame.observationId);
  assert.equal(stale.result.reason, 'STALE_OBSERVATION');
  assert.equal(state.actions.length, 2);
  state.window = '.Home';
  state.source = xml;
  const normal = (await wb.refresh(id)).frame;
  assert.equal(normal.visualFallback, undefined);
  assert.equal(normal.controls[0].labels[0], 'Search');
});

test('a dismissed keyboard with a retained input view allows visual workbench control on a non-editor screen', async t => {
  const { phone, state, transport } = await fixture(t);
  state.window = '.Home';
  state.keyboard = [
    'mInputShown=false mDecorViewVisible=false mIsInputViewShown=true',
    'mInputStarted=true mInputViewStarted=false',
    'mInputEditorInfo:',
    '  inputType=0x0',
    '  packageName=example.chat',
  ].join('\n');
  const { wb, id } = await androidWorkbench(t, phone, transport);
  const report = await wb.probe(id);
  assert.equal(report.controllable, true);
  assert.equal(report.visualFallback, true);
  const { frame } = await wb.refresh(id);
  assert.ok(frame.stable && frame.visualFallback);
  const tap = await wb.action(id, { action: 'tap', x: 0.5, y: 0.5 }, frame.observationId);
  assert.equal(tap.result.status, 'succeeded');
  assert.equal(state.actions.length, 1);
});

test('autoplay leaves static search results usable but cannot authorize a tap on a moving cover', async t => {
  const { phone, state, transport } = await fixture(t, 'com.tencent.mm');
  state.window = '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI';
  const block = (left, top, width, height, background) => ({
    left, top, input: { create: { width, height, channels: 3, background } },
  });
  const frames = await Promise.all(['#264270', '#0a865b', '#a1207a'].map(color =>
    sharp({ create: { width: 540, height: 1155, channels: 3, background: '#ededed' } }).composite([
      block(374, 72, 74, 44, '#07bc64'),
      block(11, 284, 253, 338, color), block(276, 284, 253, 338, '#092967'),
      block(11, 622, 253, 95, 'white'), block(276, 622, 253, 95, 'white'),
      block(24, 640, 170, 19, '#222222'), block(290, 640, 170, 19, '#222222'),
    ]).png().toBuffer()));
  state.onScreenshot = () => { state.image = frames[state.images % frames.length]; };
  const { wb, id } = await androidWorkbench(t, phone, transport);
  const { frame } = await wb.refresh(id);
  assert.ok(frame.visualFallback && frame.stable && frame.observationId);
  await assert.rejects(wb.action(id, { action: 'tap', x: 0.25, y: 0.4 }, frame.observationId),
    /VISUAL_TARGET_UNCLEAR/);
  assert.deepEqual(state.actions, []);
  const { frame: fresh } = await wb.refresh(id);
  const caption = await wb.action(id, { action: 'tap', x: 0.25, y: 0.56 }, fresh.observationId);
  assert.equal(caption.result.status, 'succeeded');
  assert.equal(state.actions.length, 1);
  state.onScreenshot = undefined;
  state.image = await picture();
  const changed = await wb.action(id, { action: 'tap', x: 0.25, y: 0.56 }, caption.frame.observationId);
  assert.equal(changed.result.reason, 'STALE_OBSERVATION');
  assert.equal(state.actions.length, 1);
});

test('visual OCR targets dispatch once and missing trees never prove selector absence', async t => {
  const { phone, state } = await fixture(t);
  const before = await phone.snapshot();
  const recognize = async png => {
    assert.deepEqual(png, state.image);
    return [{ text: 'Search', confidence: 0.97, x: 0.3, y: 0.2 }];
  };
  await executeTextTarget(phone, identity, before, 'Search', 'tap', AbortSignal.timeout(5000), recognize);
  assert.equal(state.actions[0][0].x, 324);
  assert.equal(state.actions[0][0].y, 462);
  await assert.rejects(executeStep(phone, identity, {
    kind: 'waitFor', selector: { id: 'loading' }, state: 'hidden', timeoutMs: 1,
  }), /LAYOUT_UNAVAILABLE/);
  await assert.rejects(executeStep(phone, identity, { kind: 'tap', selector: { label: 'Search' } }), /ELEMENT_NOT_FOUND/);
  assert.equal(state.actions.length, 1);
});

test('fallback checks the same window, geometry, and pixels across reads and transport reuse', async t => {
  const { phone, state, open } = await fixture(t);
  const first = await phone.snapshot();
  const again = await phone.withDispatch(dispatch).snapshot();
  const tap = { kind: 'tap', point: { x: 0.4, y: 0.3 } };
  const swipe = { kind: 'swipe', from: tap.point, to: { x: 0.4, y: 0.7 }, duration: 200 };
  const guard = guardObservation(identity, first, tap);
  guard(again);
  guard(await (await open()).snapshot());
  assert.equal(state.sources, 1);
  assert.ok(!JSON.stringify(first).includes(state.image.toString('base64')));
  state.owner = '123';
  const different = await phone.snapshot();
  assert.throws(() => guard(different), /STALE_OBSERVATION/);
  state.owner = 'abc';
  state.image = await picture(300);
  await assert.rejects(executeStep(phone, identity, swipe, guardObservation(identity, first, swipe)), /STALE_OBSERVATION/);
  const other = state.image, original = await picture();
  state.onScreenshot = () => { state.image = state.image === other ? original : other; };
  await assert.rejects(captureView(phone, identity), /STALE_OBSERVATION/);
  state.onScreenshot = () => { state.owner = 'def'; };
  await assert.rejects(phone.snapshot(), /STALE_OBSERVATION/);
  assert.deepEqual(state.actions, []);
});

test('a verified WeChat root failure avoids repeating the slow probe across activities for one minute', async t => {
  const { phone, state, open } = await fixture(t, 'com.tencent.mm');
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  state.window = '.ui.LauncherUI';
  const first = await phone.snapshot();
  assert.ok(first.visualFallback);
  state.source = xml.replaceAll('example.chat', 'com.tencent.mm');
  state.window = '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI';
  const rebound = await open();
  const search = await rebound.snapshot();
  assert.ok(search.visualFallback);
  assert.notEqual(first.visualFallback.fingerprint, search.visualFallback.fingerprint);
  assert.throws(() => guardObservation(identity, first, { kind: 'check' })(search), /STALE_OBSERVATION/);
  now += 59_000;
  state.window = '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI';
  const before = state.images;
  state.lock = 'authentication';
  await assert.rejects(rebound.snapshot(), /DEVICE_AUTH_REQUIRED/);
  assert.equal(state.images, before);
  state.lock = 'unlocked';
  assert.ok((await rebound.snapshot()).visualFallback);
  assert.equal(state.sources, 1);
  now += 2000;
  state.window = '.ui.LauncherUI';
  assert.equal((await rebound.snapshot()).controls[0].labels[0], 'Search');
  assert.equal(state.sources, 2);
});

const wechat = 'com.tencent.mm', launcher = '.ui.LauncherUI', fts = '.plugin.fts.ui.FTSMainUI';
const results = '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI';
const tabs = '.plugin.webview.ui.tools.fts.MMFTSSearchTabWebViewUI';
const wechatXml = xml.replaceAll(app, wechat);

test('verified empty WeChat controls follow launcher → search → results for one fixed minute', async t => {
  const { phone, state, open } = await fixture(t, wechat);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  state.window = launcher;
  state.source = '<hierarchy/>';
  const home = await phone.snapshot();
  assert.ok(home.visualFallback);
  const reads = state.sources;
  state.source = wechatXml;
  now += 30_000;
  state.window = wechat + fts;
  const rebound = await open();
  const search = await rebound.snapshot();
  assert.ok(search.visualFallback);
  assert.throws(() => guardObservation(identity, home, { kind: 'check' })(search), /STALE_OBSERVATION/);
  now += 29_999;
  state.window = results;
  state.lock = 'authentication';
  await assert.rejects(rebound.snapshot(), /DEVICE_AUTH_REQUIRED/);
  assert.equal(state.images, 2);
  state.lock = 'unlocked';
  const page = await rebound.snapshot();
  assert.ok(page.visualFallback);
  assert.throws(() => guardObservation(identity, search, { kind: 'check' })(page), /STALE_OBSERVATION/);
  assert.equal(state.images, 3);
  assert.equal(state.sources, reads);
  now += 1;
  assert.equal((await rebound.snapshot()).controls[0].labels[0], 'Search');
  assert.equal(state.sources, reads + 1);
});

test('an empty native FTSMainUI can skip a probe on either exact results activity', async t => {
  const { state, open } = await fixture(t, wechat);
  for (const window of [wechat + results, tabs]) {
    const device = await open('android', window);
    state.window = fts;
    state.source = '<hierarchy><node package="com.tencent.mm" bounds="[0,0][0,0]"/></hierarchy>';
    assert.ok((await device.snapshot()).visualFallback);
    const reads = state.sources;
    state.source = wechatXml;
    state.window = window;
    assert.ok((await device.snapshot()).visualFallback);
    assert.equal(state.sources, reads);
  }
});

test('empty hierarchies never skip native probes for other activities or shortcuts', async t => {
  const { state, open } = await fixture(t, wechat);
  for (const [from, to] of [[launcher, results], ['.Other', fts], [fts, launcher],
    [fts, results + 'Overlay'], [fts, '.Other'], [results, tabs]]) {
    const device = await open('android', from + to);
    state.window = from;
    state.source = '<hierarchy/>';
    assert.ok((await device.snapshot()).visualFallback);
    state.window = to;
    state.source = wechatXml;
    assert.equal((await device.snapshot()).controls[0].labels[0], 'Search');
  }
});

test('another package with identical activity names still reads the results hierarchy', async t => {
  const { phone, state } = await fixture(t);
  state.window = fts;
  state.source = '<hierarchy/>';
  assert.ok((await phone.snapshot()).visualFallback);
  state.window = results;
  state.source = xml;
  assert.equal((await phone.snapshot()).controls[0].labels[0], 'Search');
});

test('unverified frames, invalid XML or timeouts mixed with empty XML cannot skip a results probe', async t => {
  const { state, open } = await fixture(t, wechat);
  for (const invalid of ['<broken', '', { error: 'timeout', message: 'transient' }, undefined]) {
    const device = await open('android', 'bad-' + state.sources);
    state.window = fts;
    state.source = '<hierarchy/>';
    if (invalid === undefined) {
      state.lock = 'authentication';
      await assert.rejects(device.snapshot(), /DEVICE_AUTH_REQUIRED/);
      state.lock = 'unlocked';
    } else {
      state.nextSource = () => { state.nextSource = undefined; return invalid; };
      assert.ok((await device.snapshot()).visualFallback);
    }
    state.window = results;
    state.source = wechatXml;
    assert.equal((await device.snapshot()).controls[0].labels[0], 'Search');
  }
});

test('a stale transition keeps the verified WeChat root timeout but cannot extend it or authorize the old frame', async t => {
  const { phone, state } = await fixture(t, 'com.tencent.mm');
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const first = await phone.snapshot();
  state.source = xml.replaceAll('example.chat', 'com.tencent.mm');
  now += 59_000;
  state.window = '.Transition';
  state.onScreenshot = () => { state.window = '.Results'; };
  await assert.rejects(phone.snapshot(), /STALE_OBSERVATION/);
  state.onScreenshot = undefined;
  const results = await phone.snapshot();
  assert.ok(results.visualFallback);
  assert.equal(results.window, '.Results');
  assert.equal(state.sources, 1);
  assert.throws(() => guardObservation(identity, first, { kind: 'check' })(results), /STALE_OBSERVATION/);
  now += 1000;
  state.window = '.Next';
  assert.equal((await phone.snapshot()).controls[0].labels[0], 'Search');
  assert.equal(state.sources, 2);
});

test('a previous sample cannot confirm a new root timeout when the device is locked', async t => {
  const { phone, state } = await fixture(t, 'com.tencent.mm');
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  assert.ok((await phone.snapshot()).visualFallback);
  now += 60_000;
  state.lock = 'authentication';
  await assert.rejects(phone.snapshot(), /DEVICE_AUTH_REQUIRED/);
  assert.equal(state.sources, 2);
  assert.equal(state.images, 1);
  state.lock = 'unlocked';
  state.window = '.Other';
  state.source = xml.replaceAll('example.chat', 'com.tencent.mm');
  assert.equal((await phone.snapshot()).controls[0].labels[0], 'Search');
  assert.equal(state.sources, 3);
});

test('an ordinary timeout or an unverified WeChat window never disables a new activity’s native probe', async t => {
  const { phone, state } = await fixture(t, 'com.tencent.mm');
  state.lock = 'authentication';
  await assert.rejects(phone.snapshot(), /DEVICE_AUTH_REQUIRED/);
  state.lock = 'unlocked';
  state.source = { error: 'timeout', message: 'transient source error' };
  state.window = '.Other';
  assert.ok((await phone.snapshot()).visualFallback);
  const reads = state.sources;
  assert.ok(reads > 1);
  state.source = xml.replaceAll('example.chat', 'com.tencent.mm');
  state.window = '.Different';
  assert.equal((await phone.snapshot()).controls[0].labels[0], 'Search');
  assert.equal(state.sources, reads + 1);
});

test('each side of a screenshot rechecks power, focus, keyguard and IME without duplicate policy queries', async t => {
  const { phone, state } = await fixture(t);
  state.policy = 'KeyguardServiceDelegate\nshowing=false\nsecure=true\n' +
    'KeyguardStateMonitor\nmIsShowing=false\nmInputRestricted=false\n';
  assert.ok((await phone.snapshot()).visualFallback);
  const probes = ['dumpsys window', 'dumpsys input_method', 'dumpsys power'];
  assert.deepEqual(state.commands.sort(), [...probes, ...probes].sort());
  state.onScreenshot = () => { state.policy = state.policy.replace('mIsShowing=false', 'mIsShowing=true'); };
  await assert.rejects(phone.snapshot(), /DEVICE_LOCKED/);
  state.policy = '';
  state.onScreenshot = () => { state.keyboard = 'mInputShown=true'; };
  await assert.rejects(phone.snapshot(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.equal(state.commands.filter(cmd => cmd === 'dumpsys window policy').length, 2);
});

test('only Android hierarchy errors can enter visual mode, and the next native read wins', async t => {
  const { phone, state, open } = await fixture(t);
  await assert.rejects((await open('ios')).snapshot(), /AccessibilityNodeInfo/);
  state.source = { error: 'invalid session id', message: 'No session' };
  await assert.rejects(phone.snapshot(), /No session/);
  state.source = { error: 'no such window', message: 'window not found' };
  await assert.rejects(phone.snapshot(), /FOREGROUND_APP_UNAVAILABLE/);
  state.source = { error: 'unknown error', message: 'device offline' };
  await assert.rejects(phone.snapshot(), /device offline/);
  assert.equal(state.images, 0);
  state.source = { error: 'timeout', message: 'source unavailable' };
  const before = await phone.snapshot();
  assert.ok(before.visualFallback);
  state.source = xml;
  const other = await open('android', 'other');
  assert.equal((await other.snapshot()).visualFallback, undefined);
  const now = performance.now();
  let time = now + 31_000;
  t.mock.method(performance, 'now', () => time);
  phone.deferHierarchyRetry();
  assert.ok((await phone.snapshot()).visualFallback);
  time += 11_000;
  const fresh = await phone.snapshot();
  assert.equal(fresh.visualFallback, undefined);
  assert.equal(fresh.controls[0].labels[0], 'Search');
  assert.throws(() => guardObservation(identity, before, { kind: 'check' })(fresh), /STALE_OBSERVATION/);
});

test('empty or malformed Android hierarchies require an actual screenshot', async t => {
  const { open, state } = await fixture(t);
  for (const source of ['', null, '<hierarchy/>', '<broken']) {
    state.source = source;
    const device = await open('android', 'empty-' + state.sources);
    assert.ok((await device.snapshot()).visualFallback);
  }
  assert.equal(state.images, 4);
});

test('screenshot mode fails closed on secure UI, blank or malformed images and bad dimensions', async t => {
  const { phone, state } = await fixture(t);
  state.lock = 'authentication';
  await assert.rejects(phone.snapshot(), /DEVICE_AUTH_REQUIRED/);
  state.lock = 'unlocked';
  state.keyboard = 'mInputShown=true\nmInputEditorInfo:\n  inputType=0x81\n  packageName=example.chat';
  await assert.rejects(phone.snapshot(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.equal(state.images, 0);
  state.keyboard = 'mInputShown=false';
  state.image = Buffer.from('broken');
  await assert.rejects(phone.snapshot(), /INVALID_PNG/);
  state.image = await sharp({ create: { width: 150, height: 150, channels: 3, background: 'black' } }).png().toBuffer();
  await assert.rejects(phone.snapshot(), /SCREENSHOT_GEOMETRY_MISMATCH/);
  state.image = await sharp({ create: { width: 540, height: 1155, channels: 3, background: 'black' } }).png().toBuffer();
  await assert.rejects(phone.snapshot(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(state.actions, []);
});
