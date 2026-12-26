import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { parse } from 'yaml';
import sharp from 'sharp';
import { parseTask, runTask } from '../../../dist/automation/tasks/task.js';
import { runWechatRoute } from '../../../dist/automation/tasks/wechat-route.js';
import { verifiedAndroidVisualView, visualView } from '../../../dist/perception/capture.js';

const app = 'com.tencent.mm';
const home = '.ui.LauncherUI', chat = '.ui.chatting.ChattingUI';
const search = '.plugin.fts.ui.FTSMainUI', direct = '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI';
const definition = {
  schemaVersion: 1, id: 'wechat.discover', goal: 'Verify Discovery', apps: [app],
  actions: [{ name: 'check', app, route: 'wechatDiscovery' }],
  checkpoints: [{ name: 'verified', app, route: 'wechatDiscovery', afterAction: 'check' }],
  limits: { turns: 2, ms: 5000 },
};

test('restricted routes require one matching checkpoint, Android and the exact package with no arbitrary WeChat actions', async () => {
  const { components } = parse(readFileSync(new URL('../../../docs/openapi.yaml', import.meta.url), 'utf8'));
  const Ajv = createRequire(import.meta.url)('ajv/dist/2020.js').default;
  const validate = new Ajv({ strict: false }).compile({ components, $ref: '#/components/schemas/TaskDefinition' });
  assert.ok(validate(definition), JSON.stringify(validate.errors));
  await parseTask(definition, 'android');
  await assert.rejects(parseTask(definition, 'harmony'), /INVALID_TASK_ACTION/);
  for (const [key, patch] of [
    ['actions', { step: { action: 'back' } }], ['actions', { visual: false }],
    ['actions', { route: 'tap' }], ['actions', { app: 'example.other' }],
    ['checkpoints', { foreground: true }], ['checkpoints', { target: { id: 'not-a-route' } }],
    ['checkpoints', { state: 'hidden' }], ['checkpoints', { window: '.ui.LauncherUI' }],
  ]) {
    const task = { ...definition, [key]: [{ ...definition[key][0], ...patch }] };
    assert.equal(validate(task), false);
    await assert.rejects(parseTask(task, 'android'), /INVALID_TASK_ACTION|INVALID_CHECKPOINT/);
  }
  await assert.rejects(parseTask({ ...definition, checkpoints: [{ ...definition.checkpoints[0], route: 'wechatHome' }] },
    'android'), /INVALID_CHECKPOINT/);
  for (const step of [{ action: 'back' }, { action: 'tap', x: .5, y: .5 }, { action: 'input', id: 'chat', text: 'X' }])
    await assert.rejects(parseTask({ ...definition, actions: [...definition.actions, { name: 'unsafe', app, step }] },
      'android'), /INVALID_TASK_ACTION/);
});

const width = 1080, height = 2310;
const lens = '<g fill="none" stroke="black" stroke-width="4"><circle cx="892" cy="163" r="19"/><path d="M906 177l11 11"/></g>';
const png = async (active, icon = lens) => sharp(Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="white"/>${icon}
    <rect x="150" y="314" width="130" height="42" fill="#333333"/>
    <rect x="150" y="488" width="130" height="42" fill="#444444"/>
    <rect x="150" y="662" width="130" height="42" fill="#555555"/>
    <rect x="95" y="2260" width="80" height="30" fill="#191919"/>
    <rect x="635" y="2260" width="80" height="30" fill="#252525"/>
    <rect x="${active ? 650 : 110}" y="2200" width="50" height="40" fill="#07c160"/>
  </svg>`)).removeAlpha().png().toBuffer();
const active = await png(true), inactive = await png(false), noLens = await png(true, '');
const frame = (window = home, image = active, extra = {}, protect = verifiedAndroidVisualView) =>
  protect({ app, window, windowIdentity: 'window-' + window, width, height, rotation: 0, controls: [],
    visualEditorInactive: true, ...extra }, 'pixels', image);
const line = (text, x = .5, y = .5) => ({ text, x, y, confidence: .99 });
const ocr = (hasDirect = false, discovery = true) => async (crop, size) => {
  if (size.width === 140) {
    const pixel = await sharp(crop).extract({ left: 70, top: 30, width: 1, height: 1 }).raw().toBuffer();
    return [line(pixel[0] === 25 ? '微信' : '发现')];
  }
  const [red] = await sharp(crop).extract({ left: 100, top: 45, width: 1, height: 1 }).raw().toBuffer();
  const text = red === 51 ? '视频号' : red === 68 ? '扫一扫' : red === 85 && hasDirect ? '搜一搜' : '';
  return discovery && text ? [line(text)] : [];
};

function fixture(start, destination, recognize = ocr()) {
  const writes = [];
  let after = false;
  const device = {
    snapshot: async () => after ? destination() : start(),
    async back() { writes.push('back'); after = true; },
    async perform(step) { writes.push(step); after = true; },
    screenshot: assert.fail,
  };
  const run = (route, switched = false) => runWechatRoute(device, 'android:fixture', route, start(), start(), switched,
    device.snapshot, AbortSignal.timeout(6000), recognize);
  return { device, run, writes };
}

test('only an explicit switch into a known chat can issue a single Back and must return to the verified launcher', async () => {
  const f = fixture(() => frame(chat), () => frame(home));
  await assert.rejects(f.run('wechatHome'), /WECHAT_CHAT_RECOVERY_UNAVAILABLE/);
  assert.deepEqual(f.writes, []);
  assert.equal((await f.run('wechatHome', true)).view.window, home);
  assert.deepEqual(f.writes, ['back']);
  const stuck = fixture(() => frame(chat), () => frame(chat));
  await assert.rejects(stuck.run('wechatHome', true), /WECHAT_ROUTE_UNVERIFIED/);
  assert.deepEqual(stuck.writes, ['back']);
  for (const start of [() => frame(chat, active, { visualEditorInactive: false }),
    () => frame(direct), () => frame(search), () => frame(chat, active, {}, visualView)]) {
    const blocked = fixture(start, assert.fail);
    await assert.rejects(blocked.run('wechatHome', true), /WECHAT_/);
    assert.deepEqual(blocked.writes, []);
  }
});

test('Discovery matches the measured footer and verifies its selected state and public entry labels', async () => {
  const f = fixture(() => frame(home, inactive), () => frame(home));
  assert.equal((await f.run('wechatDiscovery')).view.window, home);
  assert.equal(f.writes[0].kind, 'tap');
  assert.equal(f.writes[0].point.x, .625);
  assert.ok(f.writes[0].point.y > .97);
  const current = fixture(() => frame(), assert.fail);
  assert.equal((await current.run('wechatDiscovery')).action, 'observed');
  const wrong = fixture(() => frame(), assert.fail, ocr(false, false));
  await assert.rejects(wrong.run('wechatDiscovery'), /WECHAT_DISCOVERY_UNVERIFIED/);
  assert.deepEqual(wrong.writes, []);
  let reads = 0;
  const changed = fixture(() => frame(home, ++reads > 2 ? active : inactive), assert.fail);
  await assert.rejects(changed.run('wechatDiscovery'), /STALE_OBSERVATION/);
  assert.deepEqual(changed.writes, []);
});

test('the public entry and global magnifier never substitute for one another', async () => {
  const f = fixture(() => frame(), () => frame(search));
  await assert.rejects(f.run('wechatSearch'), /WECHAT_SEARCH_ENTRY_UNAVAILABLE/);
  assert.deepEqual(f.writes, []);
  assert.equal((await f.run('wechatGlobalSearch')).view.window, search);
  assert.equal(f.writes.length, 1);
  assert.ok(f.writes[0].point.x > .8 && f.writes[0].point.y < .1);
  const missing = fixture(() => frame(home, noLens), assert.fail);
  await assert.rejects(missing.run('wechatGlobalSearch'), /WECHAT_GLOBAL_SEARCH_UNAVAILABLE/);
  assert.deepEqual(missing.writes, []);
  const actual = fixture(() => frame(), () => frame(direct), ocr(true));
  assert.equal((await actual.run('wechatSearch')).view.window, direct);
  const wrong = fixture(() => frame(), () => frame(search), ocr(true));
  await assert.rejects(wrong.run('wechatSearch'), /WECHAT_ROUTE_UNVERIFIED/);
  assert.equal(wrong.writes.length, 1);
});

test('auto-focus is only read-only destination evidence for two matching non-sensitive IME reports', async () => {
  for (const type of [1, 129]) {
    const f = fixture(() => frame(), () => frame(search, active, { visualEditorInactive: false }));
    f.device.focusedInput = { insert: assert.fail, read: async () =>
      ({ identity: 'editor-1', fieldId: '1', inputType: type, cursor: 0, window: search }) };
    if (type === 1) assert.equal((await f.run('wechatGlobalSearch')).view.window, search);
    else await assert.rejects(f.run('wechatGlobalSearch'), /WECHAT_ROUTE_UNVERIFIED/);
    assert.equal(f.writes.length, 1);
  }
});

test('public search or a chat without an earlier switch never exposes a Back or content to the model', async () => {
  for (const window of [chat, direct]) {
    const f = fixture(() => frame(window), assert.fail);
    const task = await parseTask({ ...definition, actions: [{ ...definition.actions[0], route: 'wechatHome' }],
      checkpoints: [{ ...definition.checkpoints[0], route: 'wechatHome' }] }, 'android');
    const decide = async (messages, tools, deadline, count) => {
      count();
      assert.doesNotMatch(JSON.stringify({ messages, tools }), /image_url|ChattingUI|WebViewUI|"back"|pixels/);
      const { observationId } = JSON.parse(messages.at(-1).content);
      return { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: {
        name: 'act', arguments: JSON.stringify({ observationId, action: 'check' }),
      } }] };
    };
    const result = await runTask(f.device, 'android:test', task, decide, false, AbortSignal.timeout(4000));
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /WECHAT_/);
    assert.deepEqual(f.writes, []);
  }
});

test('a launch receipt for a different application cannot authorize chat recovery', async () => {
  const source = 'example.other';
  const task = await parseTask({ ...definition, apps: [source, app],
    actions: [{ name: 'switch', app: source, step: { action: 'switchApp', app } },
      { name: 'recover', app, route: 'wechatHome' }],
    checkpoints: [{ name: 'home', app, route: 'wechatHome', afterAction: 'recover' }],
  }, 'android');
  let switched = false;
  const device = {
    async snapshot() { return switched ? frame(chat) : { app: source, window: 'Start', width, height, rotation: 0, controls: [] }; },
    async launch() { switched = true; return source; },
    async foregroundApp() { return source; },
    back: assert.fail, perform: assert.fail,
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    const { observationId } = JSON.parse(messages.at(-1).content);
    return { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: {
      name: 'act', arguments: JSON.stringify({ observationId, action: 'switch' }),
    } }] };
  };
  const result = await runTask(device, 'android:test', task, decide, false, AbortSignal.timeout(3000));
  assert.equal(result.reason, 'APP_NOT_FOREGROUND');
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(result.evidence, []);
});
