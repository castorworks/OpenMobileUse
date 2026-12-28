import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';
import { inspectFrame, verifyDynamicText, separateCardReadings } from '../../../dist/ai/conversation/perception.js';
import { guardObservation } from '../../../dist/execution/guards.js';
import { sameVerifiedVisualWindow, verifiedAndroidVisualView, visualView } from '../../../dist/perception/capture.js';
import { readScreenText } from '../../../dist/perception/ocr/text.js';
import { RunCaptures } from '../../../dist/service/runs/capture.js';
import { localOperation, requestsHome } from '../../../dist/ai/conversation/local.js';

const id = 'android:fixture';
const images = await Promise.all(['red', 'blue', 'green'].map(background =>
  sharp({ create: { width: 200, height: 400, channels: 3, background } }).png().toBuffer()));
async function assertAppPixels(scans, originals) {
  assert.equal(scans.length, originals.length);
  for (const [i, image] of scans.entries()) {
    const pixels = await sharp(image).raw().toBuffer();
    const original = await sharp(originals[i]).raw().toBuffer();
    const first = 15 * 200 * 3;
    assert.ok(pixels.subarray(0, first).every(v => v === 255));
    assert.ok(pixels.subarray(first).equals(original.subarray(first)));
  }
}
function view(index, patch = {}, bind = verifiedAndroidVisualView) {
  return bind({ app: 'example.stream', window: '.Feed', windowIdentity: 'surface-a',
    visualStatusBarHeight: 15, visualEditorInactive: true, width: 200, height: 400, rotation: 0,
    controls: [], ...patch }, 'image-' + index, images[index % images.length]);
}
const line = (text, y = .25, confidence = .99) => ({ text, x: .4, y, confidence });
const title = line('Public title');
test('double-column result titles cannot include the adjacent column or a More button', () => {
  const labels = (x, ...pairs) => pairs.map(([y, text]) => ({ text, x, y, confidence: .94 }));
  const whole = labels(.49, [.23, 'Account name'], [.37, 'Query - Products More'], [.64, 'Lamp _ Toy'], [.67, 'Desk Bag']);
  const left = labels(.23, [.23, 'Accou'], [.37, 'Query - Products'], [.64, 'Lamp'], [.67, 'Desk']);
  const right = labels(.76, [.37, 'More'], [.64, 'Toy'], [.67, 'Bag']);
  assert.deepEqual(separateCardReadings(whole, [left, right], () => true).map(l => l.text),
    ['Account name', 'Query - Products', 'More', 'Lamp', 'Toy', 'Desk', 'Bag']);
  const crossing = labels(.5, [.23, 'A single title']);
  assert.deepEqual(separateCardReadings(crossing, [left, labels(.56, [.23, 'title'])], () => false), crossing);
  const heading = labels(.48, [.37, 'Query - 商品 更 多']);
  assert.equal(separateCardReadings(heading, [labels(.21, [.37, 'Query - 商品']), []], () => true)[0].text,
    'Query - 商品');
});
const signal = () => AbortSignal.timeout(5000);
const device = () => {
  let index = 0;
  return { snapshot: async () => view(index++), isLocked: async () => false,
    screenshot: assert.fail, perform: assert.fail, back: assert.fail, goHome: assert.fail };
};

test('standalone Home skips OCR and planning on video, verifies the launcher twice and records one step', async () => {
  const phone = device(), actions = [], reads = [], saved = [];
  phone.goHome = async () => { actions.push('home'); return 'example.launcher'; };
  phone.foregroundApp = async () => { reads.push('foreground'); return 'example.launcher'; };
  const result = await runConversation(phone, id, 'android', [{ user: '返回桌面' }], assert.fail, signal(),
    async step => saved.push(step), () => {}, () => true, undefined, false, undefined, assert.fail,
    { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 0);
  assert.equal(result.answer, '已返回手机桌面。');
  assert.deepEqual(actions, ['home']);
  assert.deepEqual(reads, ['foreground', 'foreground']);
  assert.deepEqual(saved, [{ action: 'goHome', inApp: 'example.stream' }]);
});

test('closing foreground WeChat backgrounds only the verified package, even while Channels is playing', async () => {
  const saved = [], events = [];
  const phone = device();
  let reads = 0;
  phone.snapshot = async () => view(reads++, { app: 'com.tencent.mm', window: '.plugin.finder.ui.FinderHomeAffinityUI' });
  phone.goHome = async () => { events.push('home'); return 'example.launcher'; };
  phone.foregroundApp = async () => { events.push('read'); return 'example.launcher'; };
  phone.listApps = assert.fail;
  const result = await runConversation(phone, id, 'android', [{ user: '关闭微信' }], assert.fail, signal(),
    async step => saved.push(step), () => {}, () => true, undefined, false, undefined, assert.fail,
    { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.answer, '已将微信退到后台，并确认已返回手机桌面。未强制停止应用。');
  assert.equal(result.modelCalls, 0);
  assert.deepEqual(events, ['home', 'read', 'read']);
  assert.deepEqual(saved, [{ action: 'goHome', inApp: 'com.tencent.mm' }]);
});

test('close app never backgrounds another foreground app or implies termination or a settings change', async () => {
  const phone = device();
  phone.listApps = async () => [{ id: 'example.stream', name: '微信' }];
  const run = () => runConversation(phone, id, 'android', [{ user: '关闭微信' }], assert.fail, signal(),
    assert.fail, () => {}, () => true);
  const wrong = await run();
  assert.equal(wrong.reason, 'APP_NOT_FOREGROUND');
  assert.match(wrong.answer, /保留当前画面/);
  let reads = 0;
  phone.foregroundApp = assert.fail;
  phone.snapshot = async () => view(reads++, { app: reads === 1 ? 'com.tencent.mm' : 'example.stream' });
  assert.equal((await run()).reason, 'STALE_OBSERVATION');
  for (const text of ['关闭微信通知', '关闭应用通知', '关闭微信支付', '退出微信登录', '关闭微信视频号', '关闭蓝牙', '强制停止微信',
    '彻底关闭微信', '请问能关闭微信吗？', '输入“关闭微信”', '关闭微信，然后打开设置', 'Do not close WeChat'])
    assert.equal(localOperation(text), undefined, text);
  for (const text of ['关闭微信', '让微信退到后台', '请把微信退到后台', '关掉微信', 'Close WeChat', 'Minimize WeChat'])
    assert.equal(localOperation(text)?.kind, 'goHome', text);
});

test('Home still refuses moved windows, missing provenance, blocked pages and observe-only requests', async () => {
  for (const [patch, bind, expected] of [
    [{ windowIdentity: 'different' }, verifiedAndroidVisualView, 'STALE_OBSERVATION'],
    [{ visualEditorInactive: false }, verifiedAndroidVisualView, 'STALE_OBSERVATION'],
    [{}, visualView, 'STALE_OBSERVATION'],
    [{ controls: [{ secret: true }] }, verifiedAndroidVisualView, 'SENSITIVE_OR_BLOCKED_SCREEN'],
  ]) {
    const phone = device();
    let calls = 0;
    phone.foregroundApp = assert.fail;
    phone.snapshot = async () => calls++ ? view(1, patch, bind) : view(0);
    const result = await runConversation(phone, id, 'android', [{ user: 'Go to the home screen.' }], assert.fail,
      signal(), assert.fail, () => {}, () => true);
    assert.equal(result.reason, expected);
  }
  const blocked = await runConversation({ snapshot: assert.fail, goHome: assert.fail }, id, 'android',
    [{ user: '返回桌面' }], assert.fail, signal(), assert.fail, () => {}, () => true,
    undefined, false, undefined, assert.fail, { intent: { observeOnly: true, requested: [] } });
  assert.equal(blocked.reason, 'ACTION_NOT_AUTHORIZED');
  for (const text of ['返回桌面吗？', '不要返回桌面', '输入“返回桌面”', '打开微信首页', '返回应用首页', '返回桌面，然后打开设置'])
    assert.equal(localOperation(text), undefined);
  assert.equal(requestsHome('请记下“第一步，返回桌面，然后等待”'), false);
});

test('a compound task can leave a dynamic video with Home but receives no point or Back tools', async () => {
  const phone = device(), records = [];
  const launcher = 'example.launcher';
  const snapshot = phone.snapshot;
  let home = 0;
  phone.goHome = async () => { home++; return launcher; };
  phone.foregroundApp = async () => launcher;
  phone.snapshot = async () => !home ? snapshot() : {
    app: launcher, window: 'launcher', width: 200, height: 400, rotation: 0,
    controls: [{ id: 'settings', labels: ['设置'], role: 'Button', clickable: true, enabled: true, editable: false,
      secret: false, focused: false, bounds: { x: 0, y: 10, width: 40, height: 40 } }],
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    if (!home) {
      const offered = tools.map(t => t.function.name);
      assert.ok(offered.includes('home'));
      assert.ok(!offered.some(t => ['tap', 'tap_visual', 'swipe', 'back', 'launch_app'].includes(t)));
    }
    const [name, args] = home ? ['finish', { evidence: 'foreground', message: '已确认桌面。' }] : ['home', {}];
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(phone, id, 'android', [{ user: '返回桌面，确认当前应用' }], decide, signal(),
    async step => records.push(step.action), () => {}, () => true, undefined, false, undefined, async () => [],
    { intent: { observeOnly: false, readOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(home, 1);
  assert.deepEqual(records, ['goHome']);
});

test('a changing Android screenshot grants no gesture receipts and keeps the live channel in visual mode', async () => {
  const stored = [], blockers = [];
  const captures = new RunCaptures({ prepare: assert.fail }, {
    async save(_id, kind, _format, bytes, metadata, publish) {
      stored.push(kind);
      assert.equal(bytes, images[0]);
      assert.equal(metadata.observationId, undefined);
      assert.equal(publish, undefined);
    },
  }, 60000, assert.fail, (deviceId, blocked, visualFallback) => blockers.push({ deviceId, blocked, visualFallback }));
  const run = { row: { deviceId: id, id: 'capture' }, platform: 'android', device: device(), signal: signal(),
    request: { kind: 'capture', input: { includeIcons: true, includeRefs: true, reconcilePendingActions: true } } };
  const { result } = await captures.capture(run);
  assert.equal(result.visualFallback, true);
  assert.equal(result.stable, false);
  assert.equal(result.iconStatus, 'skipped');
  for (const field of ['observationId', 'gestureObservationId', 'backObservationId']) assert.equal(result[field], undefined);
  assert.deepEqual(stored, ['screenshot']);
  assert.deepEqual(blockers, [{ deviceId: id, blocked: undefined, visualFallback: true }]);
  run.device.isLocked = async () => true;
  await assert.rejects(captures.capture(run), /DEVICE_LOCKED/);
  assert.deepEqual(stored, ['screenshot']);
});

test('window, editor, protection, geometry and provenance changes cannot use the read-only exception', async () => {
  const first = view(0);
  assert.equal(sameVerifiedVisualWindow(first, view(1)), true);
  for (const patch of [{ windowIdentity: 'other' }, { window: '.Other' }, { app: 'another' },
    { rotation: 1 }, { width: 400 }, { visualStatusBarHeight: 32 }, { visualEditorInactive: false },
    { focusedEditorIdentity: 'editor' }, { visualMotion: { left: .1, right: .5, top: .3, bottom: .6 } }]) {
    assert.equal(sameVerifiedVisualWindow(first, view(1, patch)), false);
  }
  assert.equal(sameVerifiedVisualWindow(first, structuredClone(view(1))), false);
  assert.equal(sameVerifiedVisualWindow(first, view(1, {}, visualView)), false);
  const other = view(1);
  const point = { x: .4, y: .25 };
  assert.throws(() => guardObservation(id, first, { kind: 'tap', point })(other), /STALE_OBSERVATION/);
  await assert.rejects(readScreenText({ snapshot: async () => other }, id, first, signal(), undefined,
    async () => [title]), /STALE_OBSERVATION/);
});

test('one pixel of OCR rounding needs identical label pixels on each independent frame', async () => {
  const fixed = await Promise.all(['red', 'blue', 'green'].map(background =>
    sharp({ create: { width: 200, height: 400, channels: 3, background } }).composite([{
      input: { create: { width: 200, height: 30, channels: 3, background: 'white' } }, top: 85, left: 0,
    }]).png().toBuffer()));
  const sample = i => verifiedAndroidVisualView({ ...view(i), visualFallback: undefined }, 'frame-' + i, fixed[i]);
  const phone = { snapshot: async () => sample(1) };
  const obs = await inspectFrame(phone, id, sample(0), signal(), {
    inspectScreen: true, sendImage: false, allowDynamicRead: true,
    recognizeText: async image => {
      const [red] = await sharp(image).extract({ left: 0, top: 80, width: 1, height: 1 }).raw().toBuffer();
      return [line('Name', red === 255 ? .25 : .2525)];
    },
  });
  assert.equal(obs.screenText.get('v1').text, 'Name');
  const again = async () => [line('Name', .2475)];
  assert.equal((await verifyDynamicText(phone, obs, sample(2), ['v1'], signal(), again)).get('v1').y, .25);
  await assert.rejects(verifyDynamicText(phone, obs, view(2), ['v1'], signal(), again), /STALE_OBSERVATION/);
  await assert.rejects(verifyDynamicText(phone, obs, sample(2), ['v1'], signal(), async () => [line('Name', .26)]), /STALE_OBSERVATION/);
});

test('read-only OCR keeps only independently matched stable text and confirms new evidence after a decision', async () => {
  const phone = device();
  const seen = [];
  const observation = await inspectFrame(phone, id, await phone.snapshot(), signal(), {
    inspectScreen: true, sendImage: true, allowDynamicRead: true,
    recognizeText: async image => {
      seen.push(image);
      return [title, line('ticker-' + seen.length), line('moving', seen.length / 3),
        line('status', .01), line('weak', .4, .55), line('repeat'), line('repeat', .7)];
    },
  });
  await assertAppPixels(seen, images.slice(0, 2));
  assert.equal(observation.ocrImage, images[0]);
  assert.equal(observation.dynamicRead, true);
  assert.equal(observation.modelFrame, undefined);
  assert.equal(observation.frame, undefined);
  assert.deepEqual([...observation.screenText.values()], [{ text: title.text, x: title.x, y: title.y }]);
  for (const current of [[], [line('Changed')], [line(title.text, .5)], [title, title], [line(title.text, .25, .55)]]) {
    await assert.rejects(verifyDynamicText(phone, observation, view(2), ['v1'], signal(), async () => current),
      /STALE_OBSERVATION/);
  }
  await assert.rejects(verifyDynamicText(phone, observation, view(2), ['v1'], signal(),
    async () => [title, line('请输入验证码')]), /SENSITIVE_OR_BLOCKED_SCREEN/);
  await assert.rejects(verifyDynamicText(phone, observation, view(2, { windowIdentity: 'other' }), ['v1'], signal(),
    async () => [title]), /STALE_OBSERVATION/);
});

test('a public account name is read above its type across independent frames, with no authorization from the crop', async () => {
  const base = { app: 'com.tencent.mm', window: '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI',
    windowIdentity: 'fixed', visualEditorInactive: true, visualStatusBarHeight: 22,
    width: 500, height: 1000, rotation: 0, controls: [] };
  const png = await sharp({ create: { width: 500, height: 1000, channels: 3, background: 'white' } }).png().toBuffer();
  const sample = i => verifiedAndroidVisualView({ ...base }, 'different-' + i, png);
  const phone = { snapshot: async () => sample(1), perform: assert.fail };
  let count = 0;
  const recognize = async (_image, size) => {
    if (size.width === 500) return [line('公同名称', .568), { ...line('服务号', .6), x: .33 }, line('课程升级', .65)];
    count++;
    return [{ ...line('公司名称', 22 / 75), x: 71 / 320 }, { ...line('服务号', 54 / 75), x: 36 / 320 }];
  };
  const read = fn => inspectFrame(phone, id, sample(0), signal(), {
    inspectScreen: true, sendImage: false, allowDynamicRead: true, beforeSingleSwipe: true, recognizeText: fn });
  const result = await read(recognize);
  assert.deepEqual([...result.cardHints], [['v1', '服务号']]);
  assert.equal(result.screenText.get('v1').text, '公司名称');
  assert.equal(result.stableForSwipe, false);
  await verifyDynamicText(phone, result, sample(2), ['v1'], signal(), recognize);
  assert.equal(count, 3);
  const changed = async (...args) => (await recognize(...args)).map(l => l.text === '公司名称' ? line('其他名称', l.y) : l);
  await assert.rejects(verifyDynamicText(phone, result, sample(3), ['v1'], signal(), changed), /STALE_OBSERVATION/);
  await assert.rejects(read(async (...args) => [...await recognize(...args), line('请输入验证码', .81)]),
    /SENSITIVE_OR_BLOCKED_SCREEN/);
});

test('post-swipe public result verification survives a player starting only outside the checked row', async () => {
  const base = { app: 'com.tencent.mm', window: '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI',
    windowIdentity: 'fixed', visualEditorInactive: true, visualStatusBarHeight: 22,
    width: 500, height: 1000, rotation: 0, controls: [] };
  const motion = { left: .01, top: .2, right: .45, bottom: .34 };
  const sample = async (n, labelColor, visualMotion) => {
    const png = await sharp({ create: { width: 500, height: 1000, channels: 3, background: 'white' } })
      .composite([
        { top: 220, left: 10, input: { create: { width: 200, height: 100, channels: 3,
          background: n === 0 ? 'red' : 'blue' } } },
        { top: 510, left: 10, input: { create: { width: 100, height: 20, channels: 3, background: labelColor } } },
      ]).png().toBuffer();
    return verifiedAndroidVisualView({ ...base, visualMotion }, 'image-' + n, png);
  };
  const one = await sample(0, 'black'), two = await sample(1, 'black', motion);
  const phone = { snapshot: async () => two, perform: assert.fail };
  const observe = async next => inspectFrame({ snapshot: async () => next }, id, one, signal(), {
    inspectScreen: true, sendImage: false, allowDynamicRead: true, beforeSingleSwipe: true,
    recognizeText: async () => [line('Stable caption', .52)],
  });
  assert.equal((await observe(two)).stableForSwipe, false);
  assert.equal((await observe(await sample(0, 'black'))).stableForSwipe, true);
  const ocr = async (_png, size) => size.width === 500 ? [line('Active player', .25)] : [line('Stable caption', .45)];
  const result = await inspectFrame(phone, id, one, signal(), {
    inspectScreen: true, sendImage: true, allowDynamicRead: true, afterFinalSwipe: true, recognizeText: ocr,
  });
  assert.equal(result.dynamicRead, true);
  assert.equal(result.modelFrame, undefined);
  assert.equal(sameVerifiedVisualWindow(one, two), false);
  assert.deepEqual([...result.screenText.values()].map(x => x.text), []); // duplicate captions in both columns
  const read = async (_png, size) => size.width === 500 ? [line('Stable caption', .52), line('Active player', .25)] : [];
  const verified = await inspectFrame(phone, id, one, signal(), {
    inspectScreen: true, sendImage: false, allowDynamicRead: true, afterFinalSwipe: true, recognizeText: read,
  });
  assert.deepEqual([...verified.screenText.values()].map(x => x.text), ['Stable caption']);
  const third = await sample(2, 'black');
  assert.equal((await verifyDynamicText(phone, verified, third, ['v1'], signal(), read)).size, 1);
  await assert.rejects(verifyDynamicText(phone, verified, await sample(3, 'green'), ['v1'], signal(), read), /STALE_OBSERVATION/);
  assert.throws(() => guardObservation(id, one, { kind: 'tap', point: { x: .3, y: .52 } })(two), /STALE_OBSERVATION/);
});

test('dynamic chat checks the reading again before saving and finishing, without a tap or shared image', async () => {
  const phone = device(), records = [], scans = [];
  let decisions = 0;
  const decide = async (messages, tools, _deadline, count) => {
    count();
    assert.ok(!messages.some(m => Array.isArray(m.content)));
    assert.ok(!tools.some(t => ['tap', 'tap_visual', 'back', 'home', 'launch_app', 'swipe', 'locate']
      .includes(t.function.name)));
    const evidence = tools.find(t => t.function.name === 'finish')?.function.parameters.properties.evidence;
    assert.ok(!evidence?.enum.includes('foreground'));
    const obs = JSON.parse(messages.at(-1).content);
    const [name, args] = tools[0].function.name === 'verify_goal'
      ? ['verify_goal', { state: 'complete', delivery: 'included', expected: 1, cited: ['f1'] }]
      : ++decisions === 1 ? ['save_finding', { target: obs.screenText[0].ref }]
        : ['finish', { evidence: obs.screenText[0].ref, message: title.text }];
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(phone, id, 'android', [{ user: 'Read the current title.' }],
    decide, signal(), async step => records.push(step.action), () => {}, () => true, undefined, true,
    undefined, async image => { scans.push(image); return [title]; },
    { intent: { observeOnly: true, requested: [] } });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.evidence[0].fields[0].value, title.text);
  assert.deepEqual(records, ['checkScreenText', 'checkScreenText']);
  await assertAppPixels(scans, [...images, ...images]);
});

for (const action of ['save_finding', 'finish']) {
  test('a title moving after the decision cannot support ' + action, async () => {
    const phone = device(), records = [], events = [];
    let scans = 0, decisions = 0;
    const decide = async (messages, _tools, _deadline, count) => {
      count();
      const obs = JSON.parse(messages.at(-1).content);
      const name = decisions++ ? 'stop_task' : action;
      const args = name === 'stop_task' ? { message: 'Page changed' }
        : name === 'finish' ? { evidence: 'v1', message: title.text } : { target: 'v1' };
      return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
        function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
    };
    const result = await runConversation(phone, id, 'android', [{ user: 'Read the current title.' }],
      decide, signal(), async step => records.push(step.action), (_name, outcome) => events.push(outcome),
      () => true, undefined, false, undefined, async () => [++scans < 3 ? title : line(title.text, .6)],
      { intent: { observeOnly: true, requested: [] } });
    assert.equal(result.status, 'failed');
    assert.ok(events.includes('STALE_OBSERVATION'));
    assert.equal(result.evidence, undefined);
    assert.deepEqual(records, []);
  });
}
