import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { openWechatChannels } from '../../../dist/automation/tasks/wechat-channels.js';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';

const app = 'com.tencent.mm';
const home = '.ui.LauncherUI', finder = '.plugin.finder.ui.FinderHomeAffinityUI';
const width = 1080, height = 2310;
const fixture = (window, controls = []) => ({
  app, window, windowIdentity: window, width, height, rotation: 0, controls, visualEditorInactive: true,
});
const button = (label, x, y) => ({
  id: label, labels: [label], role: 'Button', enabled: true, clickable: true, editable: false,
  secret: false, focused: false, bounds: { x, y, width: 100, height: 50 },
});
const page = window => window === home ? fixture(home, [
  button('发现', 625, 2220), button('视频号', 160, 300), button('扫一扫', 160, 475),
]) : fixture(finder, [{ ...button('推荐', 690, 120), checked: true }]);
const ask = (device, recognize = assert.fail) =>
  openWechatChannels(device, 'android:mock', AbortSignal.timeout(8000), recognize);

test('Channels launches only WeChat, selects the measured Discovery tab and enters its first recommendation', async () => {
  const writes = [];
  let stage = 'other';
  const device = {
    foregroundApp: async () => stage === 'other' ? 'other' : app,
    async launch(step, guard) {
      assert.equal(step.app, app);
      guard(app);
      stage = 'chats';
      writes.push('launch');
      return app;
    },
    snapshot: async () => stage === 'chats' ? fixture(home, [button('发现', 625, 2220)]) : page(stage),
    async perform(step) {
      assert.equal(step.kind, 'tap');
      const label = step.selector.id;
      writes.push(label);
      stage = label === '发现' ? home : finder;
    },
  };
  await ask(device);
  assert.deepEqual(writes, ['launch', '发现', '视频号']);
});

const image = svg => sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2310">' +
  svg + '</svg>')).png().toBuffer();
const discovery = await image(
  '<rect width="100%" height="100%" fill="white"/>' +
  '<rect x="150" y="314" width="130" height="42" fill="#333333"/>' +
  '<rect x="150" y="488" width="130" height="42" fill="#444444"/>' +
  '<rect x="95" y="2260" width="80" height="30" fill="#191919"/>' +
  '<rect x="635" y="2260" width="80" height="30" fill="#252525"/>' +
  '<rect x="650" y="2200" width="50" height="40" fill="#07c160"/>');
const channels = await image(
  '<rect width="100%" height="100%" fill="#212121"/>' +
  '<rect x="685" y="180" width="110" height="5" fill="white"/>' +
  '<rect x="690" y="120" width="100" height="44" fill="white"/>');

async function recognize(crop, size) {
  if (size.height === 72) return [{ text: '推荐', x: .5, y: .5, confidence: .99 }];
  const pixel = await sharp(crop).extract({ left: size.width / 2, top: size.height / 2, width: 1, height: 1 }).raw().toBuffer();
  const text = { 25: '微信', 37: '发现', 51: '视频号', 68: '扫一扫' }[pixel[0]];
  return text ? [{ text, x: .5, y: .5, confidence: .99 }] : [];
}

test('a previously paused Android visual player re-enters through Discovery without swiping or reading chat text', async () => {
  const actions = [];
  let window = finder, sequence = 0;
  const device = {
    foregroundApp: async () => app,
    snapshot: async () => verifiedAndroidVisualView(fixture(window), 'motion-' + sequence++,
      window === finder ? channels : discovery),
    async back() { actions.push('back'); window = home; },
    async perform(step) {
      actions.push(step.kind);
      assert.ok(Math.abs(step.point.x * width - 215) < 2);
      assert.ok(Math.abs(step.point.y * height - 335) < 2);
      window = finder;
    },
    screenshot: assert.fail,
  };
  await ask(device, recognize);
  assert.deepEqual(actions, ['back', 'tap']);
});

test('a changed target, active editor or unrelated page cannot trigger navigation', async () => {
  for (const initial of [fixture('.ui.chatting.ChattingUI'), { ...page(finder), visualEditorInactive: false },
    { ...page(finder), focusedEditorIdentity: 'private' }]) {
    await assert.rejects(ask({ foregroundApp: async () => app, snapshot: async () => initial, back: assert.fail,
      perform: assert.fail }), /STALE_OBSERVATION|WECHAT_CHANNELS_PAGE_UNVERIFIED/);
  }
  let reads = 0;
  await assert.rejects(ask({ foregroundApp: async () => app, snapshot: async () => ++reads < 3 ? page(home) : page(finder),
    perform: assert.fail }), /STALE_OBSERVATION/);
});

test('an unexpected selected Channels tab is never accepted as the recommendation feed', async () => {
  let taps = 0;
  const device = {
    foregroundApp: async () => app,
    snapshot: async () => taps ? fixture(finder) : page(home),
    async perform() { taps++; },
    screenshot: async () => channels,
  };
  await assert.rejects(ask(device, async () => [{ text: '同城', x: .5, y: .5, confidence: .99 }]),
    /WECHAT_RECOMMENDATION_UNVERIFIED/);
  assert.equal(taps, 1);
});

const reminder = (icon = '<path d="M89 1371l27 27M116 1371l-27 27" stroke="#777" stroke-width="5"/>') =>
  image('<rect width="100%" height="100%" fill="#212121"/>' +
    '<rect x="22" y="1304" width="1036" height="941" rx="62" fill="white"/>' +
    '<rect x="510" y="1426" width="60" height="32" fill="#07c160"/>' + icon);
const notice = await reminder();
const verified = png => verifiedAndroidVisualView(fixture(finder), 'dynamic', png);
const recognizeReminder = async (png, size) => {
  if (size.width === 855) return [{ text: '为 呵护 未成年人 健康成长， 微信 推出 未成', confidence: .95 }];
  if (size.width === 357) return [{ text: '设置 未成年人 模式', confidence: .97 }];
  return recognize(png, size);
};

test('Channels closes only the measured X of the verified optional reminder, even on an already open player', async () => {
  for (const alreadyOpen of [true, false]) {
    const actions = [];
    let state = alreadyOpen ? 'reminder' : 'home';
    const device = {
      foregroundApp: async () => app, back: assert.fail, screenshot: assert.fail,
      snapshot: async () => state === 'home' ? verifiedAndroidVisualView(fixture(home), 'discovery', discovery)
        : verified(state === 'reminder' ? notice : channels),
      async perform(step) {
        assert.equal(step.kind, 'tap');
        if (state === 'home') {
          actions.push('channels');
          state = 'reminder';
        } else {
          assert.equal(state, 'reminder');
          assert.ok(Math.abs(step.point.x * width - 103) < 2);
          assert.ok(Math.abs(step.point.y * height - 1385) < 2);
          actions.push('close');
          state = 'playing';
        }
      },
    };
    await ask(device, recognizeReminder);
    assert.deepEqual(actions, alreadyOpen ? ['close'] : ['channels', 'close']);
  }
});

test('a missing cross, mismatched text or vanished reminder cannot authorize a tap', async () => {
  const wrong = await reminder('<rect x="90" y="1370" width="25" height="25" fill="#777"/>');
  for (const [source, recognizer] of [
    [() => wrong, recognizeReminder], [() => notice, async () => [{ text: '身份验证', confidence: .99 }]],
    [n => n < 3 ? notice : channels, recognizeReminder],
  ]) {
    let reads = 0;
    const device = {
      foregroundApp: async () => app, back: assert.fail, perform: assert.fail,
      snapshot: async () => verified(source(++reads)),
    };
    await assert.rejects(ask(device, recognizer), /WECHAT_CHANNELS_REMINDER_UNVERIFIED|STALE_OBSERVATION/);
  }
});

test('an unconfirmed dismissal never sends the gesture twice', async () => {
  let taps = 0;
  const device = {
    foregroundApp: async () => app, snapshot: async () => verified(notice), back: assert.fail,
    perform: async () => { taps++; },
  };
  await assert.rejects(ask(device, recognizeReminder), /WECHAT_CHANNELS_REMINDER_NOT_CLOSED/);
  assert.equal(taps, 1);
});
