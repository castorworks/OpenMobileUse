import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import timers from 'node:timers/promises';
import sharp from 'sharp';
import { decode } from '../../../dist/ai/tools/definitions.js';
import { conversationTimeLimitMs, runConversation } from '../../helpers/intent.mjs';
import { withObservationReporter } from '../../../dist/execution/observation.js';
import { captureView, visualView } from '../../../dist/perception/capture.js';
import { Harmony } from '../../../dist/devices/harmony/driver.js';

function control(id, role = 'Stack', bounds = { x: 0, y: 0, width: 10, height: 10 }) {
  return { id, role, bounds, labels: [], enabled: true, editable: false, focused: false, secret: false };
}

function phone(controls = []) {
  const view = { app: 'example.feed', window: 'main', width: 200, height: 400, rotation: 0, controls };
  return {
    view,
    snapshot: async () => view,
    async screenshot() {
      throw Error('Unexpected screenshot');
    },
    async perform() {
      throw Error('Unexpected gesture');
    },
  };
}

function frame(colour) {
  return sharp({ create: { width: 200, height: 400, channels: 3, background: colour } })
    .png()
    .toBuffer();
}

// Complete the specified replies, then cross the same turn deadline while
// waiting for the next model response. No additional action may be dispatched.
function expireAfter(t, replies) {
  t.mock.method(timers, 'setTimeout', async () => {});
  return deadline => {
    if (replies-- > 0) return false;
    t.mock.method(Date, 'now', () => deadline + 1);
    return true;
  };
}

async function run(device, choose, useImages = false, {
  user = '浏览并总结', preview, platform = 'android', contextBytes, recognizeText, clock, locator, locatorFormat, intent,
} = {}) {
  const records = [],
    events = [];
  const decide = async (messages, tools, deadline, count) => {
    count();
    if (clock?.(deadline)) return { role: 'assistant', content: null, tool_calls: [] };
    const current = messages.findLast((m) => m.role === 'user' && typeof m.content === 'string');
    const obs = JSON.parse(current.content);
    if (tools[0]?.function.name === 'verify_goal') {
      const args = { observationId: obs.observationId, delivery: 'included', state: 'unverified', expected: 0 };
      return { role: 'assistant', content: null, tool_calls: [{ id: 'audit', type: 'function',
        function: { name: 'verify_goal', arguments: JSON.stringify(args) } }] };
    }
    const choice = choose(
      obs,
      tools.map((t) => t.function.name),
      messages,
      tools,
    );
    if (typeof choice === 'string') return { role: 'assistant', content: choice, tool_calls: [] };
    const [name, args] = choice;
    return {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          type: 'function',
          id: obs.observationId,
          function: { name, arguments: chatArguments(name, obs.observationId, args) },
        },
      ],
    };
  };
  decide.contextBytes = contextBytes;
  const result = await runConversation(
    device,
    platform + ':test',
    platform,
    [{ user }],
    decide,
    new AbortController().signal,
    async (s) => records.push(s),
    (name, status) => events.push(status),
    () => true,
    undefined,
    useImages,
    preview,
    recognizeText,
    { locator, locatorFormat, ...(intent && { intent }) },
  );
  return { result, records, events };
}

for (const [platform, app, marker] of [
  ['harmony', 'com.ohos.sceneboard', 'ScreenLockRootComponent'],
  ['android', 'com.android.systemui', 'com.android.systemui:id/keyguard_status_view'],
  ['android', 'com.android.systemui', 'keyguard_indication_area'],
  ['android', 'com.android.systemui', 'com.android.systemui:id/keyguard_bottom_area'],
  ['ios', 'com.apple.springboard', 'LockScreen'],
]) {
  test(platform + ' lock screen ' + marker + ' stops before discovery, model, image or recording', async () => {
    const device = phone([control(marker), control('sl_clock')]);
    device.view.app = app;
    device.listApps = () => assert.fail('unexpected lookup');
    const { result, records } = await run(device, () => assert.fail('unexpected decision'), true,
      { user: '打开小红书', platform, preview: () => assert.fail('unexpected preview') });
    assert.equal(result.reason, 'DEVICE_LOCKED');
    assert.equal(result.status, 'failed');
    assert.equal(result.replyRequested, false);
    assert.match(result.answer, /解锁/);
    assert.equal(result.modelCalls, 0);
    assert.deepEqual(records, []);
  });
}

test('chat retries with other tools after a rejected keyboard dismissal without replaying it', async () => {
  for (const code of ['KEYBOARD_UNAVAILABLE', 'KEYBOARD_DISMISS_UNVERIFIED']) {
    const device = phone([control('open', 'Button')]);
    let attempts = 0;
    device.dismissKeyboard = async () => { attempts++; throw Error(code); };
    const { result, records, events } = await run(device, (obs, tools) => {
      if (attempts) {
        assert.equal(obs.lastBlocker.outcome, code);
        assert.ok(!tools.includes('dismiss_keyboard'));
        throw Error('TIME_BUDGET');
      }
      assert.ok(tools.includes('dismiss_keyboard'));
      return ['dismiss_keyboard', {}];
    }, false, { user: '收起键盘' });
    assert.equal(result.reason, 'TIME_BUDGET');
    assert.equal(result.status, 'failed');
    assert.ok(events.includes(code));
    assert.equal(result.modelCalls, 2);
    assert.match(result.answer, /键盘/);
    assert.equal(attempts, 1);
    assert.deepEqual(records, []);
  }
});

test('a failed driver lock probe stops the turn, with native fallback only when no probe is configured', async () => {
  const device = phone([control('sl_clock')]);
  device.view.app = 'com.ohos.sceneboard';
  device.isLocked = async () => true;
  const locked = await run(device, () => assert.fail('no decision'), false, { user: 'Open Notes' });
  assert.match(locked.result.answer, /unlock/);
  device.isLocked = async () => { throw Error('unsupported'); };
  const unknown = await run(device, () => assert.fail('no decision'), false, { user: 'Open Notes' });
  assert.equal(unknown.result.reason, 'LOCK_STATE_UNAVAILABLE');
  assert.match(unknown.result.answer, /lock state/);
  delete device.isLocked;
  const free = await run(device, () => ['finish', { evidence: 'foreground', message: 'ok' }]);
  assert.equal(free.result.status, 'succeeded');
  device.view.app = 'example.clock';
  device.view.controls.push(control('ScreenLockRootComponent'));
  const custom = await run(device, () => ['finish', { evidence: 'foreground', message: 'ok' }]);
  assert.equal(custom.result.status, 'succeeded');
});

test('locking between model decision and action stops before dispatch', async () => {
  const device = phone([control('open', 'Button')]);
  device.view.app = 'com.ohos.sceneboard';
  const { result, records } = await run(device, () => {
    device.view.controls = [control('MainPageView_Screen_Lock_Home')];
    return ['swipe', { direction: 'up' }];
  });
  assert.equal(result.reason, 'DEVICE_LOCKED');
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(records, []);
});

for (const [platform, name, installed] of [
  ['harmony', '小红书', { id: 'com.xingin.xhs_hos' }],
  ['android', '小红书', { id: 'com.xingin.xhs' }],
  ['ios', 'Note Book', { id: 'example.Notes', name: 'Note  Book' }],
  ['harmony', '阅读器', { id: 'example.reader', name: '阅读器' }],
]) {
  test(platform + ' resolves ' + name + ' locally and records an app identifier', async () => {
    const device = phone([control('home', 'Button')]);
    let lookups = 0;
    device.listApps = async () => {
      lookups++;
      return [installed, { id: 'unrelated.private' }, { id: 'invalid id', name }];
    };
    device.launch = async (step, guard) => {
      assert.equal(step.app, installed.id);
      guard(step.app);
      device.view.app = step.app;
      return step.app;
    };
    device.foregroundApp = async () => device.view.app;
    const { result, records } = await run(device, (obs, tools, messages) => {
      assert.ok(!JSON.stringify(messages).includes('unrelated.private'));
      if (obs.app === installed.id) return ['finish', { evidence: 'foreground', message: 'ok' }];
      assert.ok(tools.includes('open_app_by_name'));
      return ['open_app_by_name', { name }];
    }, false, { user: '打开' + name, platform });
    assert.equal(result.status, 'succeeded');
    assert.equal(lookups, 1);
    assert.deepEqual(records[0], { action: 'launchApp', app: installed.id, inApp: 'example.feed' });
  });
}

test('duplicate display names require a choice without dispatch', async () => {
  const device = phone([control('home')]);
  device.listApps = async () => ['example.one', 'example.two'].map(id => ({ id, name: 'Notes' }));
  const { result, records } = await run(device, () => ['open_app_by_name', { name: 'notes' }]);
  assert.equal(result.reason, 'AMBIGUOUS_APP_NAME');
  assert.equal(result.replyRequested, false);
  assert.match(result.answer, /example\.one, example\.two/);
  assert.deepEqual(records, []);
});

test('launch tool schema and local decoder distinguish identifiers from names before discovery', async () => {
  const device = phone([control('home')]);
  let reads = 0;
  device.listApps = async () => { reads++; return [{ id: 'example.reader', name: '阅读器' }]; };
  device.launch = async step => {
    device.view.app = step.app;
    return step.app;
  };
  device.foregroundApp = async () => device.view.app;
  const { result, events, records } = await run(device, (obs, names, messages, tools) => {
    if (obs.app === 'example.reader') return ['finish', { evidence: 'foreground', message: 'ok' }];
    if (obs.lastBlocker) {
      assert.equal(reads, 0);
      assert.match(obs.nextDecision, /open_app_by_name/);
      return ['open_app_by_name', { name: '阅读器' }];
    }
    const { observationId } = obs;
    const schema = tools.find(t => t.function.name === 'launch_app').function.parameters.properties.app;
    const validate = app => decode(tools, 'launch_app', JSON.stringify({ observationId, app }));
    for (const id of ['settings', 'com.xingin.xhs_hos', 'example.App-1']) {
      assert.match(id, new RegExp(schema.pattern));
      assert.equal(validate(id), null);
    }
    for (const id of ['阅读器', 'Reader', 'a..b', '-x.y', 'a.b\n', 'a.b;cmd', 'a.b c', 'a.' + 'x'.repeat(199)])
      assert.equal(validate(id), 'INVALID_ARGUMENTS');
    for (const name of [' ', 'a\nb', '', 'x'.repeat(101)])
      assert.equal(decode(tools, 'open_app_by_name', JSON.stringify({ observationId, name })), 'INVALID_ARGUMENTS');
    return ['launch_app', { app: '阅读器' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(reads, 1);
  assert.deepEqual(events, ['INVALID_ARGUMENTS', 'dispatched', 'observed']);
  assert.equal(records[0].app, 'example.reader');
});

test('if discovery is unavailable only a driver-verified identifier can launch', async () => {
  const device = phone([control('home')]);
  device.listApps = async () => { throw Error('APP_LIST_UNAVAILABLE'); };
  const attempted = [];
  device.launch = async step => {
    attempted.push(step.app);
    throw Error('APP_NOT_INSTALLED');
  };
  const { result, events, records } = await run(device, obs => {
    if (!obs.lastBlocker) return ['open_app_by_name', { name: '小红书' }];
    if (obs.lastBlocker.outcome === 'APP_NAME_UNRESOLVED') return ['launch_app', { app: 'example.reader' }];
    return ['stop_task', { message: '请确认应用标识' }];
  });
  assert.equal(result.replyRequested, false);
  assert.deepEqual(attempted, ['example.reader']);
  assert.deepEqual(events, ['APP_NAME_UNRESOLVED', 'APP_NOT_INSTALLED']);
  assert.deepEqual(records, []);
});

test('a missing alias and an unlisted ID cannot dispatch, and one lookup serves the turn', async () => {
  const device = phone([control('home')]);
  let reads = 0;
  device.listApps = async () => { reads++; return [{ id: 'different.app' }]; };
  const { result, records, events } = await run(device, obs => {
    if (!obs.lastBlocker) return ['open_app_by_name', { name: '小红书' }];
    if (obs.lastBlocker.outcome === 'APP_NAME_UNRESOLVED') return ['launch_app', { app: 'com.xingin.xhs' }];
    return ['stop_task', { message: '请确认应用标识' }];
  }, false, { platform: 'harmony' });
  assert.equal(reads, 1);
  assert.equal(result.replyRequested, false);
  assert.deepEqual(events, ['APP_NAME_UNRESOLVED', 'APP_ID_NOT_LISTED']);
  assert.deepEqual(records, []);
});

test('five alternating actions on an unchanged screen still allow a verified finish', async () => {
  const device = phone([control('a', 'Button'), control('b', 'Button', { x: 20, y: 0, width: 10, height: 10 })]);
  const still = await frame('#202020');
  let actions = 0;
  device.perform = async () => { actions++; };
  const { result, records } = await run(device, (obs, tools) => {
    if (actions === 3) assert.match(obs.nextDecision, /not changed/);
    assert.ok(!tools.includes('report_partial'));
    if (actions === 5) {
      assert.equal(obs.unchangedAfterActions, 5);
      assert.ok(tools.includes('tap'));
      return ['finish', { evidence: obs.controls[0].ref, message: '还是同一页。' }];
    }
    assert.ok(actions < 5);
    return ['tap', { target: obs.controls[actions % 2].ref }];
  }, false, { preview: async () => actions % 2 ? undefined : still });
  assert.equal(result.status, 'succeeded');
  assert.equal(actions, 5);
  assert.deepEqual(records.map(s => s.action), [...Array(5).fill('tap'), 'check']);
});

test('waiting repeatedly on an unchanged screen is bounded by the original deadline', async t => {
  const device = phone([control('loading')]);
  const { result, records } = await run(device, obs => {
    assert.ok((obs.unchangedAfterActions ?? 0) <= 5);
    return ['wait', {}];
  }, false, { clock: expireAfter(t, 5) });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(result.modelCalls, 6);
  assert.equal(records.length, 5);
  assert.ok(records.every(step => step.action === 'pause'));
});

test('a new control at the unchanged-screen threshold restores normal navigation', async () => {
  const device = phone([control('a', 'Button'), control('b', 'Button', { x: 20, y: 0, width: 10, height: 10 })]);
  let actions = 0;
  device.perform = async () => {
    if (++actions === 5) device.view.controls = [control('next', 'Button')];
  };
  const { result } = await run(device, (obs, tools) => {
    if (actions === 5) {
      assert.equal(obs.unchangedAfterActions, undefined);
      assert.ok(tools.includes('tap'));
      return ['finish', { evidence: obs.controls[0].ref, message: '出现新页面。' }];
    }
    return ['tap', { target: obs.controls[actions % 2].ref }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(actions, 5);
});

test('changing preview pixels break a run of identical controls without sending images to the model', async () => {
  const device = phone([control('a', 'Button'), control('b', 'Button', { x: 20, y: 0, width: 10, height: 10 })]);
  const images = [await frame('#000000'), await frame('#FFFFFF')];
  let actions = 0;
  device.perform = async () => { actions++; };
  const { result } = await run(device, (obs, tools, messages) => {
    assert.equal(obs.unchangedAfterActions, undefined);
    assert.ok(!messages.some(m => Array.isArray(m.content)));
    if (actions === 7) return ['finish', { evidence: obs.controls[0].ref, message: 'ok' }];
    return ['tap', { target: obs.controls[actions % 2].ref }];
  }, false, { preview: async () => images[actions % 2] });
  assert.equal(result.status, 'succeeded');
  assert.equal(actions, 7);
});

test('a comment close with an unverified outcome ends the turn after one tap', async () => {
  const device = phone([control('back_btn', 'Button')]);
  let sends = 0;
  device.perform = async () => { sends++; throw Error('COMMENT_PANEL_STILL_OPEN'); };
  const { result, records } = await run(device, obs => ['tap', { target: obs.controls[0].ref }]);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'COMMENT_PANEL_STILL_OPEN');
  assert.equal(sends, 1);
  assert.deepEqual(records, []);
});

// Skip the 10 s foreground poll while exercising the actual launch timeout branch.
function expireLaunchPoll(t) {
  let time = 0;
  t.mock.method(performance, 'now', () => (time += 10001));
}

for (const evidence of ['foreground', 'n1', 'plain reply', 'finish_visual']) {
  test('unconfirmed app launch cannot finish with ' + evidence + ' on another screen', async t => {
    expireLaunchPoll(t);
    const device = phone([control('open', 'Button')]);
    device.view.app = 'example.launcher';
    const target = 'example.reader';
    device.listApps = async () => [{ id: target, name: '阅读器' }];
    device.launch = async () => target;
    device.foregroundApp = async () => device.view.app;
    device.screenshot = async () => frame('blue');
    const { result, records } = await run(device, (obs, tools) => {
      if (!obs.unconfirmedApp) return ['open_app_by_name', { name: '阅读器' }];
      assert.equal(obs.unconfirmedApp, target);
      const message = '已打开阅读器';
      if (evidence === 'plain reply') return message;
      if (evidence === 'finish_visual') {
        if (obs.observationId === 't2') return ['inspect_screen', {}];
        assert.ok(tools.includes('finish_visual'));
        return ['finish_visual', { message, x: 0.5, y: 0.5 }];
      }
      return ['finish', { evidence, message }];
    }, true, { user: '打开阅读器', clock: expireAfter(t, evidence === 'finish_visual' ? 3 : 2) });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'TIME_BUDGET');
    assert.equal(result.modelCalls, evidence === 'finish_visual' ? 4 : 3);
    assert.doesNotMatch(result.answer, /已打开阅读器/);
    assert.deepEqual(records, []);
  });
}

test('navigation alone cannot resolve a launch that never reaches its target', async t => {
  expireLaunchPoll(t);
  const device = phone([control('open', 'Button')]);
  device.launch = async () => 'example.reader';
  device.foregroundApp = async () => device.view.app;
  device.perform = async () => { device.view.app = 'example.unrelated'; };
  const { result, records } = await run(device, obs => {
    if (obs.observationId === 't1') return ['launch_app', { app: 'example.reader' }];
    if (obs.observationId === 't2') return ['tap', { target: 'n1' }];
    assert.equal(obs.unconfirmedApp, 'example.reader');
    assert.equal(obs.app, 'example.unrelated');
    return ['finish', { evidence: 'foreground', message: 'Done' }];
  }, false, { user: 'Open Reader', clock: expireAfter(t, 3) });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(result.modelCalls, 4);
  assert.deepEqual(records.map(s => s.action), ['tap']);
});

test('a delayed settings launch is recorded once after its resolved app is observed', async (t) => {
  expireLaunchPoll(t);
  const device = phone([control('heading', 'Text')]);
  const targetApp = 'vendor.oem.settings';
  const launches = [];
  device.launch = async (step, guard) => {
    assert.equal(step.app, 'settings');
    guard(targetApp);
    launches.push(step.app);
    device.view.app = targetApp;
    return targetApp;
  };
  device.foregroundApp = async () => 'vendor.transition';
  const { result, records, events } = await run(device, (obs) =>
    obs.app === targetApp
      ? ['finish', { evidence: 'foreground', message: '设置已打开。' }]
      : ['launch_app', { app: 'settings' }],
  );
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(launches, ['settings']);
  assert.deepEqual(events, ['APP_NOT_FOREGROUND', 'observed', 'observed']);
  assert.deepEqual(records.map((s) => [s.inApp, s.action]), [
    ['example.feed', 'launchApp'], [targetApp, 'check'],
  ]);
});

for (const firstRequest of ['settings', 'vendor.oem.settings']) {
  test('an unconfirmed launch via ' + firstRequest + ' can continue through the visible chooser', async (t) => {
    expireLaunchPoll(t);
    const targetApp = 'vendor.oem.settings';
    const device = phone([control('open', 'Button')]);
    let launches = 0;
    device.launch = async (step, guard) => {
      guard(targetApp);
      launches++;
      device.view.app = 'vendor.chooser';
      return targetApp;
    };
    device.foregroundApp = async () => device.view.app;
    device.perform = async (step, view, node) => {
      assert.equal(step.kind, 'tap');
      assert.equal(node.id, 'open');
      view.app = targetApp;
    };
    const { result, records, events } = await run(device, (obs) => {
      if (obs.app === targetApp) return ['finish', { evidence: 'foreground', message: '设置已打开。' }];
      if (!obs.lastBlocker) return ['launch_app', { app: firstRequest }];
      if (obs.lastBlocker.outcome === 'APP_NOT_FOREGROUND')
        return ['launch_app', { app: firstRequest === 'settings' ? targetApp : 'settings' }];
      assert.equal(obs.lastBlocker.outcome, 'APP_LAUNCH_ALREADY_ATTEMPTED');
      return ['tap', { target: obs.controls[0].ref }];
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(launches, 1);
    assert.deepEqual(events, ['APP_NOT_FOREGROUND', 'APP_LAUNCH_ALREADY_ATTEMPTED', 'dispatched', 'observed']);
    assert.deepEqual(records.map((s) => [s.inApp, s.action]), [
      ['vendor.chooser', 'tap'], [targetApp, 'check'],
    ]);
  });
}

test('ordinary foreground launches and later intentional returns still dispatch', async (t) => {
  expireLaunchPoll(t);
  const targetApp = 'example.feed';
  const device = phone([control('leave', 'Button')]);
  let launches = 0;
  device.launch = async (step, guard) => {
    guard(targetApp);
    launches++;
    device.view.app = targetApp;
    return targetApp;
  };
  device.foregroundApp = async () => 'example.transition';
  device.perform = async () => { device.view.app = 'example.launcher'; };
  let turn = 0;
  const { result, events, records } = await run(device, (obs) => {
    turn++;
    if (turn === 1 || turn === 2 || turn === 4) return ['launch_app', { app: targetApp }];
    if (turn === 3) return ['tap', { target: obs.controls[0].ref }];
    return ['finish', { evidence: 'foreground', message: '已返回应用。' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.ok(events.includes('APP_LAUNCH_ALREADY_ATTEMPTED'));
  assert.equal(launches, 2);
  assert.deepEqual(records.map((s) => s.action), ['launchApp', 'tap', 'launchApp', 'check']);
});

test('malformed Harmony launch metadata allows another route without dispatching a launch', async () => {
  const device = phone([control('shortcut', 'Button')]);
  const targetApp = 'example.browser';
  const harmony = new Harmony('test', () => assert.fail('Unexpected launch dispatch'));
  harmony.shell = async () => '{"name":"example.browser","hapModuleInfos":[';
  device.launch = (step, guard) => harmony.launch(step, guard);
  device.perform = async (step, view, node) => {
    assert.equal(node.id, 'shortcut');
    view.app = targetApp;
  };
  const { result, records } = await run(device, (obs) => {
    if (obs.app === targetApp) return ['finish', { evidence: 'foreground', message: '浏览器已打开。' }];
    if (!obs.lastBlocker) return ['launch_app', { app: targetApp }];
    assert.equal(obs.lastBlocker.outcome, 'BUNDLE_INFO_UNAVAILABLE');
    return ['tap', { target: obs.controls[0].ref }];
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(records.map((s) => s.action), ['tap', 'check']);
});

test('the model sees a search form even without a host-recognized result list', async () => {
  const device = phone([
    { ...control('query', 'TextInput'), editable: true },
    { ...control('submit', 'Button'), labels: ['搜索'] },
  ]);
  for (const user of ['输入「橘猫」然后搜索并读出第一条结果', 'Enter "cats" and search. Read the first result.']) {
    const { result, records } = await run(device, (obs, tools) => {
      assert.equal(obs.taskProgress, undefined);
      assert.ok(tools.includes('input_text') && tools.includes('verified_search'));
      return ['stop_task', { message: 'Which list should I read?' }];
    }, false, { user });
    assert.equal(result.replyRequested, false);
    assert.equal(result.modelCalls, 1);
    assert.deepEqual(records, []);
  }
});

for (const tokens of [4096, 8192, 1_000_000]) {
  test('context ' + tokens + ' keeps relevant controls and exposes only usable references', async () => {
    const contextBytes = (tokens - 1536) * 3;
    const controls = Array.from({ length: 300 }, (_, n) => ({
      ...control('row' + n, 'Button'), labels: [n === 299 ? '阅读器' : '普通文本' + n],
    }));
    const { result, records } = await run(phone(controls), (obs, names, messages, tools) => {
      assert.ok(Buffer.byteLength(JSON.stringify([messages, tools])) <= contextBytes);
      assert.equal(JSON.parse(messages[1].content).dialogue.at(-1).user, '找到阅读器');
      assert.equal(obs.dialogue, undefined);
      const refs = obs.controls.map(c => c.ref);
      const schema = name => tools.find(t => t.function.name === name).function.parameters.properties;
      assert.deepEqual(schema('tap').target.enum, refs);
      assert.deepEqual(schema('finish').evidence.enum, ['foreground', ...refs]);
      if (tokens === 1_000_000) assert.equal(refs.length, 300);
      else {
        assert.ok(refs.length > 0 && refs.length < 300);
        assert.equal(obs.contextTrimmed, true);
        assert.equal(decode(tools, 'tap', JSON.stringify({ observationId: obs.observationId, target: 'n300' })), 'INVALID_ARGUMENTS');
      }
      return ['finish', { evidence: obs.controls.find(c => c.label === '阅读器').ref, message: '已找到' }];
    }, false, { user: '找到阅读器', contextBytes });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.modelCalls, 1);
    assert.equal(records[0].id, 'row299');
  });
}

test('dense screens preserve the latest receipt and unmet launch goal in an 8192-token context', async t => {
  expireLaunchPoll(t);
  const contextBytes = (8192 - 1536) * 3;
  const device = phone(Array.from({ length: 300 }, (_, n) => control('field' + n, 'Button')));
  device.launch = async () => 'example.reader';
  device.foregroundApp = async () => device.view.app;
  const { result } = await run(device, (obs, _names, messages, tools) => {
    assert.ok(Buffer.byteLength(JSON.stringify([messages, tools])) <= contextBytes);
    if (obs.observationId === 't1') return ['launch_app', { app: 'example.reader' }];
    assert.equal(obs.unconfirmedApp, 'example.reader');
    assert.equal(obs.lastBlocker.outcome, 'APP_NOT_FOREGROUND');
    const receipt = messages.find(m => m.role === 'tool');
    assert.equal(JSON.parse(receipt.content).outcome, 'APP_NOT_FOREGROUND');
    assert.equal(messages.find(m => m.role === 'assistant').tool_calls[0].id, receipt.tool_call_id);
    return ['finish', { message: 'Done', evidence: 'foreground' }];
  }, false, { contextBytes, user: 'Open Reader', clock: expireAfter(t, 2) });
  assert.equal(result.modelCalls, 3);
  assert.equal(result.reason, 'TIME_BUDGET');
});

test('an oversized image falls back to local OCR without offering blind visual actions', async () => {
  const device = phone();
  const image = await sharp({ create: { width: 800, height: 1600, channels: 3, background: 'white' } }).png().toBuffer();
  device.screenshot = async () => image;
  const recognizeText = async () => [{ text: '阅读器', confidence: 1, x: 0.5, y: 0.5 }];
  const { result, records } = await run(device, (obs, names, messages) => {
    assert.equal(names.includes('tap_visual'), false);
    assert.equal(names.includes('finish_visual'), false);
    assert.equal(messages.some(m => Array.isArray(m.content)), false);
    return ['finish', { evidence: obs.screenText[0].ref, message: '已找到' }];
  }, true, { contextBytes: (4096 - 1536) * 3, recognizeText });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 1);
  assert.equal(records[0].action, 'checkScreenText');
});

test('a late toolbar icon is offered ahead of layout wrappers', async () => {
  const controls = Array.from({ length: 90 }, (_, i) => control('layout' + i));
  controls.push(control('toolbar_search', 'Image'));
  const device = phone(controls);
  device.perform = async (step, view, node) => {
    assert.equal(node.id, 'toolbar_search');
    view.controls = [{ ...control('search_box', 'TextInput'), editable: true }];
  };
  const { result, records } = await run(device, (obs) => {
    const field = obs.controls.find((c) => c.editable);
    if (field) return ['finish', { evidence: field.ref, message: '搜索框已打开。' }];
    return ['tap', { target: obs.controls.find((c) => c.id === 'toolbar_search').ref }];
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(
    records.map((s) => s.action),
    ['tap', 'check'],
  );
});

async function searchIcon() {
  return sharp(await frame('#eeeeee')).composite([{ input: Buffer.from(
    '<svg width="200" height="400"><circle cx="177" cy="37" r="9" fill="none" stroke="black" stroke-width="3"/><path d="M184 44 L193 53" stroke="black" stroke-width="3"/></svg>'
  ) }]).png().toBuffer();
}

const locate = ['locate', { description: '工具栏的搜索入口' }];
const stop = ['stop_task', { message: '请检查当前页面' }];
const recognition = async () => [{ text: '热门推荐', x: .5, y: .3, confidence: 1 }];

test('locate isolates an image request from the planner and returns a one-observation tap ref', async () => {
  const image = await searchIcon();
  const device = phone([{ ...control('title', 'Text'), labels: ['推荐'] }]);
  let captures = 0, lookups = 0, target;
  device.screenshot = async () => { captures++; return image; };
  const { result, records } = await run(device, (obs, names, messages, tools) => {
    if (!names.length) {
      lookups++;
      assert.equal(captures, 1);
      assert.deepEqual(obs, { description: locate[1].description, candidates: [] });
      assert.equal(messages.filter(m => Array.isArray(m.content)).length, 1);
      assert.doesNotMatch(JSON.stringify(messages), /推荐|私有词|example.feed/);
      return '{"x":0.9,"y":0.1}';
    }
    assert.equal(messages.some(m => Array.isArray(m.content)), obs.observationId === 't3');
    const refs = name => tools.find(t => t.function.name === name).function.parameters.properties;
    if (obs.observationId === 't1') {
      assert.ok(names.includes('locate'));
      assert.equal(captures, 0);
      return locate;
    }
    if (obs.observationId === 't2') {
      const hit = obs.screenText.find(t => t.source === 'located');
      assert.equal(hit.text, locate[1].description);
      target = hit.ref;
      assert.ok(refs('tap').target.enum.includes(target));
      assert.ok(!refs('finish').evidence.enum.includes(target));
      assert.ok(obs.screenText.some(t => t.text === '热门推荐'));
      assert.doesNotMatch(JSON.stringify(messages), /"rgb"|data:image/);
      return ['inspect_screen', {}];
    }
    assert.ok(!refs('tap').target.enum.includes(target));
    assert.ok(!obs.screenText.some(t => t.source === 'located'));
    return stop;
  }, true, { user: '查找「私有词」', recognizeText: recognition });
  assert.equal(lookups, 1);
  assert.equal(result.modelCalls, 4);
  assert.deepEqual(records, []);
});

test('locate keeps opaque and repeated IDs as candidates and rejects ambiguous or malformed replies', async () => {
  const image = await searchIcon();
  const button = (id, x) => ({ ...control(id, 'ImageButton', { x, y: 25, width: 30, height: 30 }), clickable: true });
  const controls = [button('opaque', 20), button('repeat', 85), button('repeat', 165),
    { ...button('disabled', 120), enabled: false }];
  for (const content of ['null', 'Here: 0.9 0.1', '{"x":1.1,"y":0.1}', '{"x":"0.9","y":0.1}',
    '{"ref":"i9"}', '{"ref":"i3","x":0.9,"y":0.1}', '{"x":0.68,"y":0.1}', '{"ref":"i1"}']) {
    const device = phone(controls);
    device.screenshot = async () => image;
    const locator = async (messages, tools, deadline, count) => {
      count();
      const input = JSON.parse(messages[1].content);
      assert.deepEqual(input.candidates.map(c => Math.round(c.x * 199)), [35, 100, 180]);
      return { role: 'assistant', content, tool_calls: [] };
    };
    const { result, records } = await run(device, (obs, names) => {
      if (obs.observationId === 't1') {
        assert.equal(Math.round(obs.controls.find(c => c.id === 'opaque').x * 199), 35);
        assert.ok(!obs.controls.some(c => c.id === 'repeat'));
        return locate;
      }
      assert.equal(obs.locationStatus, 'VISUAL_TARGET_UNCLEAR', content);
      assert.ok(!names.includes('locate'));
      assert.ok(!obs.screenText.some(t => t.source === 'located'));
      return stop;
    }, true, { locator, recognizeText: recognition });
    assert.equal(result.modelCalls, 3);
    assert.deepEqual(records, []);
  }
});

test('point-1000 only accepts one integer pair inside the screen and never guesses units', async () => {
  const image = await searchIcon();
  for (const content of ['[900,100]', '[-1,-1]', '[0.9,0.1]', '[900,100,1]', '[900,1000]',
    '["900",100]', '{"x":0.9,"y":0.1}', 'null']) {
    const device = phone([control('heading', 'Text')]);
    device.screenshot = async () => image;
    const locator = async (messages, tools, _deadline, count) => {
      count();
      assert.deepEqual(tools, []);
      assert.equal(messages.length, 1);
      assert.deepEqual(messages[0].content.map(item => item.type), ['image_url', 'text']);
      assert.ok(messages[0].content[1].text.includes(locate[1].description));
      return { role: 'assistant', content, tool_calls: [] };
    };
    const { result, records } = await run(device, obs => {
      if (obs.observationId === 't1') return locate;
      const hit = obs.screenText.find(t => t.source === 'located');
      if (content === '[900,100]') assert.deepEqual([hit.x, hit.y], [.9, .1]);
      else {
        assert.equal(hit, undefined, content);
        assert.equal(obs.locationStatus, 'VISUAL_TARGET_UNCLEAR', content);
      }
      return stop;
    }, true, { locator, locatorFormat: 'point-1000', recognizeText: recognition });
    assert.equal(result.modelCalls, 3);
    assert.deepEqual(records, []);
  }
});

test('locate rejects a decorative image over a disabled or mutating button', async () => {
  const image = await searchIcon();
  const bounds = { x: 164, y: 24, width: 32, height: 32 };
  for (const state of [{ enabled: false }, { labels: ['删除'] }]) {
    const device = phone([{ ...control('action', 'Button', bounds), clickable: true, ...state },
      control('', 'ImageView', bounds)]);
    device.screenshot = async () => image;
    const { result, records } = await run(device, (obs, names) => {
      if (!names.length) return '{"x":0.9,"y":0.1}';
      if (obs.observationId === 't1') return locate;
      assert.equal(obs.locationStatus, 'VISUAL_TARGET_UNCLEAR');
      assert.ok(!obs.screenText.some(t => t.source === 'located'));
      return stop;
    }, true, { recognizeText: recognition });
    assert.equal(result.modelCalls, 3);
    assert.deepEqual(records, []);
  }
});

test('a toolbar glyph inside an inactive search entry is eligible, other editors stay blocked', async () => {
  const image = await searchIcon();
  const field = { ...control('android:id/search_src_text', 'EditText', { x: 4, y: 20, width: 192, height: 40 }),
    clickable: true, editable: true };
  for (const [props, allowed] of [[{}, true], [{ focused: true }, false], [{ id: 'message' }, false]]) {
    const device = phone([{ ...field, ...props }]);
    device.screenshot = async () => image;
    const { result, records } = await run(device, (obs, names) => {
      if (!names.length) return '{"x":0.9,"y":0.1}';
      if (obs.observationId === 't1') return locate;
      assert.equal(obs.screenText.some(t => t.source === 'located'), allowed);
      return stop;
    }, true, { recognizeText: recognition });
    assert.equal(result.modelCalls, 3);
    assert.deepEqual(records, []);
  }
});

test('locate miss on an image-only screen allows inspection but no blind gesture', async () => {
  const device = phone();
  visualView(device.view, 'image-only', await searchIcon());
  const { result, records } = await run(device, (obs, names, messages) => {
    if (!names.length) return 'null';
    if (obs.observationId === 't1') return locate;
    if (obs.observationId === 't2') {
      assert.equal(obs.locationStatus, 'VISUAL_TARGET_UNCLEAR');
      assert.deepEqual(names.sort(), ['inspect_screen', 'stop_task', 'wait']);
      assert.ok(!messages.some(m => Array.isArray(m.content)));
      return ['inspect_screen', {}];
    }
    assert.ok(messages.some(m => Array.isArray(m.content)));
    return stop;
  }, true, { recognizeText: async () => [] });
  assert.equal(result.modelCalls, 4);
  assert.deepEqual(records, []);
});

test('a planner that rejects images can still ask the dedicated locator about an icon-only page', async () => {
  const device = phone();
  visualView(device.view, 'image-only', await searchIcon());
  let lookups = 0, rejected = false, hit;
  const locator = async (messages, tools, _deadline, count) => {
    count();
    lookups++;
    assert.deepEqual(tools, []);
    assert.ok(messages.some(m => Array.isArray(m.content)));
    return { role: 'assistant', content: '[900,100]', tool_calls: [] };
  };
  const { result, records } = await run(device, (obs, names, messages) => {
    if (!rejected) {
      assert.ok(messages.some(m => Array.isArray(m.content)));
      rejected = true;
      throw Error('MODEL_HTTP_415');
    }
    assert.ok(!messages.some(m => Array.isArray(m.content)));
    if (!lookups) {
      assert.deepEqual(names.sort(), ['locate', 'stop_task', 'wait']);
      return locate;
    }
    hit = obs.screenText.find(t => t.source === 'located');
    assert.ok(names.includes('tap'));
    return stop;
  }, true, { locator, locatorFormat: 'point-1000', recognizeText: async () => [] });
  assert.equal(result.modelCalls, 4);
  assert.equal(lookups, 1);
  assert.equal(hit?.ref, 'l1');
  assert.deepEqual(records, []);
});

test('a missing or moved visual match cannot inherit the locator tap', async () => {
  const image = await searchIcon();
  const blank = await frame('#eeeeee');
  const moved = await sharp(image).extract({ left: 156, top: 12, width: 44, height: 56 }).png().toBuffer();
  for (const next of [blank, await sharp(blank).composite([{ input: moved, top: 12, left: 36 }]).png().toBuffer()]) {
    const device = phone([control('heading', 'Text')]);
    let sent = false, taps = 0;
    device.screenshot = async () => sent ? next : image;
    device.perform = async () => { taps++; };
    const { records, events } = await run(device, (obs, names) => {
      if (!names.length) return '{"x":0.9,"y":0.1}';
      if (sent) return stop;
      if (obs.observationId === 't1') return locate;
      sent = true;
      return ['tap', { target: obs.screenText.find(t => t.source === 'located').ref }];
    }, true, { recognizeText: recognition });
    assert.ok(events.includes('VISUAL_TARGET_UNCLEAR'));
    assert.equal(taps, 0);
    assert.deepEqual(records, []);
  }
});

test('locate respects image permissions, foreground transitions and local access checks', async () => {
  const image = await searchIcon();
  for (const mode of ['off', 'changed', 'blocked', 'unavailable']) {
    const device = phone([control('heading', 'Text')]);
    device.screenshot = async () => image;
    const locator = async (_messages, _tools, _deadline, count) => {
      count();
      assert.equal(mode, 'unavailable');
      throw Error('MODEL_HTTP_415');
    };
    const { result, records } = await run(device, (obs, names) => {
      if (mode === 'off') {
        assert.ok(!names.includes('locate'));
        return stop;
      }
      if (obs.observationId === 't1') {
        if (mode === 'changed') device.view = { ...device.view, window: 'other' };
        return locate;
      }
      if (mode === 'unavailable') assert.equal(obs.locationStatus, 'LOCATOR_UNAVAILABLE');
      assert.ok(!obs.screenText.some(t => t.source === 'located'));
      return stop;
    }, mode !== 'off', { locator, recognizeText: mode !== 'blocked' ? recognition : async () =>
      [{ text: '请输入短信验证码', x: .5, y: .3, confidence: 1 }] });
    if (mode === 'blocked') assert.equal(result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
    assert.equal(result.modelCalls, mode === 'unavailable' ? 3 : mode === 'changed' ? 2 : 1);
    assert.deepEqual(records, []);
  }
});

test('a messaging task can tap an unlabeled search icon using screen coordinates', async () => {
  const device = phone();
  device.view.app = 'com.tencent.mm';
  const screen = await searchIcon();
  device.screenshot = async () => screen;
  const taps = [];
  device.perform = async (step, view) => {
    taps.push(step.kind);
    view.controls = [{ ...control('search_box', 'TextInput'), editable: true }];
  };
  const { records } = await run(device, (obs, tools) => {
    if (taps.length || obs.lastBlocker) return ['stop_task', { message: '搜索框已打开' }];
    if (tools.includes('tap_visual')) return ['tap_visual', { x: 0.9, y: 0.1, label: '搜索' }];
    return ['inspect_screen', {}];
  }, true, { user: '打开微信，给 ricl 发消息，说你好' });
  assert.deepEqual(taps, ['tap']);
  assert.equal(records[0].action, 'tapImage');
});

for (const vision of ['enabled', 'disabled', 'rejected']) {
  test('missing Android hierarchy uses one checked frame for recognition and gestures, vision=' + vision, async () => {
    const device = phone();
    const first = await frame('#eeeeee');
    const icon = await searchIcon();
    const actions = [];
    device.snapshot = async () => actions.length === 2
      ? { ...device.view, controls: [control('result', 'Text')] }
      : visualView({ ...device.view }, 'local-fingerprint-' + actions.length, actions.length ? icon : first);
    device.perform = async step => { actions.push(step); };
    let rejected = false;
    const { result, records } = await run(device, (obs, names, messages) => {
      const image = messages.some(m => Array.isArray(m.content));
      assert.ok(!JSON.stringify(messages).includes('local-fingerprint'));
      if (actions.length === 2) {
        assert.equal(obs.visualFallback, undefined);
        assert.equal(image, false);
        return ['finish', { evidence: 'n1', message: '已打开结果' }];
      }
      assert.equal(obs.visualFallback, true);
      assert.equal(image, vision !== 'disabled' && !rejected);
      assert.equal(names.includes('tap_visual'), image);
      assert.equal(names.includes('input_text'), false);
      assert.equal(obs.screenText[0].text, actions.length ? '搜索' : '更多');
      if (vision === 'rejected' && !rejected) {
        rejected = true;
        throw Error('MODEL_HTTP_415');
      }
      if (!actions.length) return ['swipe', { direction: 'up' }];
      return image ? ['tap_visual', { x: 0.9, y: 0.1, label: '搜索' }] : ['tap', { target: 'v1' }];
    }, vision !== 'disabled', {
      recognizeText: async png => [{ text: png === first ? '更多' : '搜索', x: .9, y: .1, confidence: 1 }],
    });
    assert.equal(result.status, 'succeeded', result.reason);
    assert.deepEqual(actions.map(step => step.kind), ['swipe', 'tap']);
    assert.ok(Math.abs(actions[1].point.x - .9) < .01 && Math.abs(actions[1].point.y - .1) < .01);
    assert.deepEqual(records.map(s => s.action), ['swipe', vision === 'enabled' ? 'tapImage' : 'tapScreenText', 'check']);
  });
}

test('screenshot-only verification prompts stay local and unreadable frames never authorize blind gestures', async () => {
  const device = phone();
  visualView(device.view, 'protected', await frame('white'));
  for (const text of ['密码', '请输入短信验证码', 'Login required', '', '17:14']) {
    const protectedPage = !!text && text !== '17:14';
    const checks = [];
    const { result, records } = await withObservationReporter((code, check) => checks.push({ code, check }), () =>
      run(device, assert.fail, protectedPage, {
        recognizeText: async () => text ? [{ text, x: .5, y: protectedPage ? .3 : .02, confidence: 1 }] : [],
        preview: assert.fail,
      }));
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, protectedPage ? 'SENSITIVE_OR_BLOCKED_SCREEN' : 'SCREEN_TEXT_UNAVAILABLE');
    assert.deepEqual(checks, protectedPage ? [{ code: 'SENSITIVE_OR_BLOCKED_SCREEN',
      check: text === 'Login required' ? 'ACCESS_GATE_LOGIN' : 'ACCESS_GATE_VERIFICATION' }] : []);
    assert.equal(result.modelCalls, 0);
    assert.deepEqual(records, []);
  }
});

test('an article with a credential heading stays readable only while its editor state is verified', async () => {
  const picture = await frame('white');
  const article = ['验证码', '本文介绍账号凭据的用途和保存方法。', '读者还可以比较不同应用提供的登录方式。'];
  const recognizeText = async () => article.map((text, i) => ({ text, x: .5, y: .3 + i * .1, confidence: 1 }));
  for (const staysInactive of [true, false]) {
    const device = phone();
    let reads = 0;
    device.snapshot = async () => visualView({ ...device.view, visualEditorInactive: reads++ === 0 || staysInactive },
      'article', picture);
    const decide = staysInactive ? obs => {
      assert.deepEqual(obs.screenText.map(line => line.text), article);
      return ['finish', { evidence: obs.screenText[1].ref, message: article[1] }];
    } : assert.fail;
    const { result } = await run(device, decide, false, { recognizeText });
    assert.equal(result.status, staysInactive ? 'succeeded' : 'failed', result.reason);
    assert.equal(result.reason, staysInactive ? undefined : 'SENSITIVE_OR_BLOCKED_SCREEN');
    assert.equal(result.modelCalls, staysInactive ? 1 : 0);
  }
});

test('unstable screenshot-only captures back off to 15 seconds and recover without a blind gesture', async t => {
  const device = phone();
  const picture = await frame('white');
  let reads = 0;
  const delays = [];
  t.mock.method(timers, 'setTimeout', async delay => { delays.push(delay); });
  device.snapshot = async () => visualView({ ...device.view }, String(Math.min(++reads, 21)), picture);
  const { result, records, events } = await run(device, () => {
    assert.ok(reads >= 22);
    return ['finish', { message: '画面已恢复。', evidence: 'foreground' }];
  }, true, { recognizeText: async () => [] });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(delays, [150, 300, 600, 1200, 2400, 4800, 9600, 15000, 15000, 15000]);
  assert.equal(events.filter(status => status === 'STALE_OBSERVATION').length, 10);
  assert.deepEqual(records.map(step => step.action), ['check']);
});

test('alternating image inspection and location on one page warns the planner and ends a read-only loop', async () => {
  const device = phone();
  visualView(device.view, 'image-only', await searchIcon());
  let decisions = 0, warned = false;
  const { result, records } = await run(device, (obs, names) => {
    if (!names.length) return 'null';
    if (++decisions > 15) return stop;
    if (obs.nextDecision?.includes('not changed')) warned = true;
    return names.includes('locate') ? locate : ['inspect_screen', {}];
  }, true, { recognizeText: async () => [] });
  assert.equal(warned, true);
  assert.equal(result.reason, 'NO_PROGRESS');
  assert.equal(decisions, 12);
  assert.deepEqual(records, []);
});

for (const vision of [true, false]) {
  test('read-only chat blocks ' + (vision ? 'a visual tap without a control' : 'an OCR tap on a write label'), async () => {
    const device = phone();
    visualView(device.view, 'chat', await searchIcon());
    const taps = [];
    device.perform = async step => taps.push(step.kind);
    const { records } = await run(device, obs => {
      if (taps.length || obs.lastBlocker) return stop;
      return vision ? ['tap_visual', { x: .9, y: .1, label: '更多' }] : ['tap', { target: obs.screenText[0].ref }];
    }, vision, {
      user: '打开微信，查看 RicL 的信息',
      intent: { observeOnly: false, readOnly: true, requested: [] },
      recognizeText: async () => vision ? [] : [{ text: '关注', x: .9, y: .1, confidence: 1 }],
    });
    assert.deepEqual(taps, []);
    assert.deepEqual(records, []);
  });
}

test('a misleading model label cannot bypass an explicit restriction on an OCR send button', async () => {
  const device = phone();
  visualView(device.view, 'chat', await searchIcon());
  const { result, records } = await run(device, () => ['tap_visual', { x: .9, y: .1, label: '搜索' }], true, {
    user: '搜索 DeepSeek，把结果发给我',
    intent: { observeOnly: false, requested: [], forbiddenEffects: ['send'] },
    recognizeText: async () => [{ text: '发送', x: .9, y: .1, confidence: 1 }],
  });
  assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED');
  assert.deepEqual(records, []);
});

test('a live visual tap cannot follow an identical icon into another row of an unchanged native tree', async () => {
  const device = phone([{ ...control('title', 'Text'), labels: ['推荐'] }]);
  const icon = await searchIcon();
  const changed = await sharp(await frame('#eeeeee')).composite([{ input: Buffer.from(
    '<svg width="200" height="400"><circle cx="77" cy="237" r="9" fill="none" stroke="black" stroke-width="3"/><path d="M84 244 L93 253" stroke="black" stroke-width="3"/></svg>'
  ) }]).png().toBuffer();
  let moved = false;
  device.screenshot = async () => moved ? changed : icon;
  const { records, events } = await run(device, (_, tools) => {
    if (moved) return stop;
    if (!tools.includes('tap_visual')) return ['inspect_screen', {}];
    moved = true;
    return ['tap_visual', { x: .9, y: .1, label: '搜索' }];
  }, true, { recognizeText: async () => [] });
  assert.ok(events.includes('VISUAL_TARGET_UNCLEAR'));
  assert.deepEqual(records, []);
});

test('a current OCR ref cannot tap identical text after it moves to another row', async () => {
  const device = phone();
  const image = await frame('white');
  device.screenshot = async () => image;
  let moved = false;
  const { records, events } = await run(device, obs => {
    if (moved) return stop;
    moved = true;
    return ['tap', { target: obs.screenText[0].ref }];
  }, false, { recognizeText: async () => [{ text: '详情', x: .4, y: moved ? .8 : .2, confidence: 1 }] });
  assert.ok(events.includes('STALE_OBSERVATION'));
  assert.deepEqual(records, []);
});

test('a different screenshot in the same window invalidates a planned coordinate tap', async () => {
  const device = phone();
  const icon = await searchIcon(), changed = await frame('#eeeeee');
  let moved = false;
  device.snapshot = async () => visualView({ ...device.view }, moved ? 'later' : 'original', moved ? changed : icon);
  const { result, records, events } = await run(device, () => {
    if (moved) return ['stop_task', { message: '画面已变化，请核对。' }];
    moved = true;
    return ['tap_visual', { x: .9, y: .1, label: '搜索' }];
  }, true, { recognizeText: async () => [] });
  assert.equal(result.status, 'failed');
  assert.equal(result.modelCalls, 2);
  assert.ok(events.includes('STALE_OBSERVATION'));
  assert.deepEqual(records, []);
});

test('a lost hierarchy after tapping a popup does not prove dismissal', async () => {
  const device = phone([{ ...control('close_popup', 'Button'), labels: ['关闭弹窗'] }]);
  const picture = await frame('white');
  let taps = 0;
  device.perform = async () => { taps++; };
  device.snapshot = async () => !taps ? device.view : visualView({ ...device.view, controls: [] }, 'popup', picture);
  const { result, records } = await run(device, assert.fail, false, { user: '关闭弹窗' });
  assert.equal(result.reason, 'POPUP_DISMISS_UNVERIFIED');
  assert.equal(taps, 1);
  assert.deepEqual(records, []);
});

test('an unclear visual tap can recover a native target beyond the control limit', async () => {
  const controls = Array.from({ length: 1000 }, (_, i) => control('icon' + i, 'Image'));
  controls.push(control('search', 'Image', { x: 160, y: 20, width: 40, height: 40 }));
  const device = phone(controls);
  const blank = await frame('#202020');
  device.screenshot = async () => blank;
  device.perform = async (step, view, node) => {
    assert.equal(node.id, 'search');
    assert.equal(step.point, undefined);
    view.controls = [control('search_field', 'TextInput')];
  };
  const { result, records, events } = await run(
    device,
    (obs, tools) => {
      if (obs.controls[0].id === 'search_field')
        return ['finish', { evidence: obs.controls[0].ref, message: '已看到搜索框。' }];
      if (tools.includes('inspect_screen')) return ['inspect_screen', {}];
      if (!obs.lastBlocker) {
        assert.equal(obs.controls.length, 1000);
        assert.equal(obs.controls.at(-1).ref, 'n1000');
        assert.ok(!obs.controls.some((c) => c.id === 'search'));
        return ['tap_visual', { x: 0.9, y: 0.1, label: '搜索' }];
      }
      assert.equal(obs.lastBlocker.outcome, 'VISUAL_TARGET_UNCLEAR');
      const target = obs.controls.find((c) => c.atVisualTarget && c.id === 'search');
      return ['tap', { target: target.ref }];
    },
    true,
  );
  assert.equal(result.status, 'succeeded');
  assert.ok(events.includes('VISUAL_TARGET_UNCLEAR'));
  assert.deepEqual(
    records.map((s) => s.action),
    ['tap', 'check'],
  );
});

for (const screenChanges of [false, true]) {
  test('repeated visual misses replan from the current screen, changed=' + screenChanges, async () => {
    const device = phone();
    const initial = await frame('#eeeeee');
    const changed = await frame('#222222');
    let attempted = 0;
    device.screenshot = async () => screenChanges && attempted === 2 ? changed : initial;
    device.perform = async step => {
      assert.equal(step.kind, 'swipe');
      device.view.controls = [control('channels', 'Text')];
    };
    const { result, records, events } = await run(device, (obs, tools) => {
      if (obs.controls.length) return ['finish', { evidence: obs.controls[0].ref, message: '已找到视频号。' }];
      if (attempted < 2) {
        attempted++;
        return ['tap_visual', { x: 0.88, y: 0.47, label: '视频号的更多' }];
      }
      assert.equal(tools.includes('tap_visual'), screenChanges);
      assert.ok(!tools.includes('report_partial'));
      return ['swipe', { direction: 'up' }];
    }, true);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(events, ['VISUAL_TARGET_UNCLEAR', 'VISUAL_TARGET_UNCLEAR', 'dispatched', 'observed']);
    assert.deepEqual(records.map(s => s.action), ['swipe', 'check']);
  });
}

test('navigation remains available after a thousand decisions within the deadline', async t => {
  // Exercise the real decision budget without waiting through 500 animations.
  const delays = [];
  t.mock.method(timers, 'setTimeout', async delay => { delays.push(delay); });
  const device = phone([control('open', 'Button')]);
  const picture = await frame('#202020');
  device.screenshot = async () => picture;
  device.perform = async () => {
    device.view.app = device.view.app === 'example.feed' ? 'example.item' : 'example.feed';
    // Each page has fresh content. A repeated pair of pages is now a cycle.
    device.view.controls = [control('item-' + decisions, 'Button')];
  };
  let decisions = 0;
  const { result, records } = await run(
    device,
    (obs, tools) => {
      decisions++;
      assert.ok(tools.includes('tap'));
      assert.ok(!tools.includes('report_partial'));
      if (decisions === 1001) {
        return ['finish', { evidence: obs.controls[0].ref, message: '完成。' }];
      }
      if (tools.includes('inspect_screen')) return ['inspect_screen', {}];
      return ['tap', { target: obs.controls[0].ref }];
    },
    true,
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 1001);
  assert.equal(records.length, 501);
  assert.deepEqual(delays, Array(500).fill(500));
});

test('consecutive swipes through a visual feed retain item notes across history pruning', async () => {
  const device = phone();
  const frames = await Promise.all(
    Array.from({ length: 10 }, (_, i) => frame({ r: i * 18, g: 20, b: 90 })),
  );
  let index = 0;
  device.screenshot = async () => frames[index];
  device.perform = async (step) => {
    assert.equal(step.kind, 'swipe');
    index++;
    if (index === 9) device.view.controls = [control('last_item', 'Text')];
  };
  // Keep enough native evidence on each page to force messagesFor to trim previous turns.
  device.view.controls = Array.from({ length: 70 }, (_, i) => ({
    ...control('field' + i, 'Text'),
    labels: ['内容'.repeat(60) + i],
  }));
  const { result, records } = await run(
    device,
    (obs, tools) => {
      if (tools.includes('inspect_screen')) return ['inspect_screen', {}];
      assert.deepEqual(
        obs.savedNotes,
        Array.from({ length: index }, (_, i) => '条目 ' + (i + 1)),
      );
      if (index === 9) return ['finish', { evidence: obs.controls[0].ref, message: '已读到第十条。' }];
      return ['swipe', { direction: 'up', note: '条目 ' + (index + 1) }];
    },
    true,
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'GOAL_UNVERIFIED');
  assert.equal(records.filter((s) => s.action === 'swipe').length, 9);
  assert.deepEqual(records[0].screen, {
    width: 200,
    height: 400,
    rotation: 0,
    anchors: ['field0', 'field1', 'field2'].map((id) => ({ id, role: 'Text' })),
  });
  assert.equal(JSON.parse(JSON.stringify(records)).length, records.length);
});

test('unchanged repeated gestures stop before the deadline and preserve findings', async t => {
  const device = phone();
  const blank = await frame('#202020');
  const clockTick = await sharp(blank)
    .composite([
      {
        input: { create: { width: 10, height: 5, channels: 3, background: '#eeeeee' } },
        top: 0,
        left: 0,
      },
    ])
    .png()
    .toBuffer();
  let screenshots = 0;
  device.screenshot = async () => (screenshots++ % 2 ? clockTick : blank);
  let dispatched = 0;
  device.perform = async () => {
    dispatched++;
  };
  // Even a model that ignores every recovery hint cannot repeatedly dispatch the gesture.
  const { result, events } = await run(
    device,
    () => ['swipe', { direction: 'up', note: '只读到第一条。' }],
    true,
    { clock: expireAfter(t, 7) },
  );
  assert.equal(dispatched, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'NO_PROGRESS');
  assert.equal(result.modelCalls, 7);
  assert.ok(events.includes('NO_PROGRESS'));
  assert.equal(result.replyRequested, false);
  assert.doesNotMatch(result.answer, /只读到第一条/);
  assert.match(result.answer, /上滑动/);
});

test('a fabricated report_partial call cannot end the task or replace saved findings', async t => {
  const device = phone();
  const blank = await frame('#202020');
  device.screenshot = async () => blank;
  device.perform = async () => {};
  let replies = 0;
  const { result, records, events } = await run(device, (obs, tools) => {
    assert.ok(!tools.includes('report_partial'));
    if (++replies === 7)
      return ['report_partial', { message: '页面没有显示更多结果。' }];
    return ['swipe', { direction: 'up', note: '已读到第一条。' }];
  }, true, { clock: expireAfter(t, 7) });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'TOOL_UNAVAILABLE');
  assert.equal(result.modelCalls, 7);
  assert.ok(events.includes('TOOL_UNAVAILABLE'));
  assert.equal(result.replyRequested, false);
  assert.doesNotMatch(result.answer, /已读到第一条。/);
  assert.doesNotMatch(result.answer, /页面没有显示更多结果。/);
  assert.deepEqual(records.map(s => s.action), ['swipe']);
});

test('reused native ids with changing captions support consecutive swipes without images', async () => {
  const caption = { ...control('caption', 'Text'), labels: ['第一条'] };
  const device = phone([caption]);
  const captions = ['第一条', '第二条', '第三条'];
  let index = 0;
  device.perform = async (step) => {
    assert.equal(step.kind, 'swipe');
    caption.labels = [captions[++index]];
  };
  const { result, records } = await run(device, (obs) =>
    index === 2
      ? ['finish', { evidence: obs.controls[0].ref, message: '已读到第三条。' }]
      : ['swipe', { direction: 'up' }],
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(records.length, 3);
});

test('a rejected input is replanned from the current field and only verified steps are recorded', async () => {
  const field = { ...control('query', 'TextInput'), editable: true, value: '' };
  const device = phone([field]);
  let attempts = 0;
  device.perform = async (step, view, node) => {
    assert.equal(step.kind, 'input');
    if (++attempts === 1) {
      view.controls = [{ ...field, id: 'updated_query', value: 'suggestion' }];
      throw Error('INPUT_TARGET_CHANGED');
    }
    assert.equal(node.id, 'updated_query');
    view.controls = [{ ...node, value: step.text }];
  };
  const { result, records, events } = await run(device, (obs) => {
    const target = obs.controls[0];
    if (target.value === 'hello') return ['finish', { evidence: target.ref, message: '已输入。' }];
    if (target.id === 'updated_query') assert.equal(obs.lastBlocker.outcome, 'INPUT_TARGET_CHANGED');
    return ['input_text', { target: target.ref, text: 'hello' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(events, ['INPUT_TARGET_CHANGED', 'dispatched', 'observed']);
  assert.deepEqual(records.map((s) => s.action), ['input', 'check']);
  assert.equal(records[0].id, 'updated_query');
  assert.equal(records[0].reading.value, 'suggestion');
});

const query = 'deepseek';
function field(id, value = '', labels = []) {
  return { ...control(id, 'TextInput'), editable: true, focused: true, labels, value };
}
function typeQuery(control) {
  return ['input_text', { target: control.ref, text: query }];
}

test('a focused field survives both the native control cap and prompt trimming', async () => {
  const device = phone([
    ...Array.from({ length: 1010 }, (_, i) => ({ ...control('item' + i, 'Button'), labels: ['羊肉粉'] })),
    field('editor', '', ['附近美食']),
  ]);
  let observed;
  const { result } = await run(device, (obs, _tools, messages, offered) => {
    observed = { obs, messages, offered };
    return ['stop_task', { message: '请确认。' }];
  }, false, { user: '输入羊肉粉', contextBytes: 4096 });
  assert.equal(result.replyRequested, false, result.reason);
  const { obs, messages, offered } = observed;
  const editor = obs.controls.find(c => c.id === 'editor');
  assert.ok(obs.contextTrimmed && editor?.focused);
  assert.equal(editor.value, '');
  assert.match(messages[0].content, /input_text.*占位/);
  const input = offered.find(t => t.function.name === 'input_text');
  assert.deepEqual(input.function.parameters.properties.target.enum, [editor.ref]);
});

for (const confirmed of [true, false]) {
  test(
    confirmed
      ? 'a fresh field reading confirms the original input before tapping the result'
      : 'a same-text suggestion lets the task continue without recording an unverified input',
    async () => {
      const device = phone([field('query', 'previous')]);
      const performed = [];
      device.snapshot = async () => structuredClone(device.view);
      device.perform = async (step, current, node) => {
        performed.push([step.kind, node.id]);
        if (step.kind === 'input') {
          device.view.controls = [
            field('query', confirmed ? query : ''),
            { ...control('suggestion', 'Text'), labels: [query] },
          ];
          throw Error('INPUT_NOT_VERIFIED');
        }
        device.view.controls = [control('detail', 'Text')];
      };
      const { result, records, events } = await run(device, (obs) => {
        const detail = obs.controls.find((c) => c.id === 'detail');
        if (detail) return ['finish', { evidence: detail.ref, message: '已打开结果。' }];
        const suggestion = obs.controls.find((c) => c.id === 'suggestion');
        if (suggestion) return ['tap', { target: suggestion.ref }];
        return typeQuery(obs.controls[0]);
      });
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(performed, [['input', 'query'], ['tap', 'suggestion']]);
      assert.deepEqual(
        records.map((s) => s.action),
        confirmed ? ['input', 'tap', 'check'] : ['tap', 'check'],
      );
      if (confirmed) {
        assert.equal(records[0].id, 'query');
        assert.equal(records[0].text, query);
        assert.equal(records[0].reading.value, 'previous');
      } else assert.ok(events.includes('INPUT_NOT_VERIFIED'));
    },
  );
}

test('late input verification compares the full field value beyond the model preview', async () => {
  const prefix = 'a'.repeat(160);
  const device = phone([field('query')]);
  let writes = 0;
  device.perform = async () => {
    writes++;
    device.view.controls = [field('query', prefix + 'B'), control('result', 'Text')];
    throw Error('INPUT_NOT_VERIFIED');
  };
  const { result, records, events } = await run(device, (obs) => {
    const target = obs.controls.find((c) => c.id === 'query');
    if (target.value === '')
      return ['input_text', { target: target.ref, text: prefix + 'A' }];
    assert.equal(target.value, prefix);
    return ['stop_task', { message: '还需核实最后一个字符。' }];
  });
  assert.equal(result.replyRequested, false);
  assert.equal(writes, 1);
  assert.ok(events.includes('INPUT_NOT_VERIFIED'));
  assert.deepEqual(records, []);
});

test('a full field value arriving during finish preserves the edit before the check', async () => {
  const device = phone([field('memo', '旧值')]);
  device.snapshot = async () => structuredClone(device.view);
  let writes = 0;
  device.perform = async () => { writes++; throw Error('INPUT_NOT_VERIFIED'); };
  const { result, records } = await run(device, obs => {
    if (!writes) return typeQuery(obs.controls[0]);
    device.view.controls[0].value = query;
    return ['finish', { evidence: obs.controls[0].ref, message: '已输入。' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 2);
  assert.equal(writes, 1);
  assert.deepEqual(records.map(s => [s.action, s.reading.value]), [['input', '旧值'], ['check', query]]);
});

for (const action of ['tap', 'back']) {
  test('a late page transition invalidates the old finish reference without repeating ' + action, async () => {
    const device = phone([control('entry', 'Button')]);
    device.snapshot = async () => structuredClone(device.view);
    let moves = 0;
    device.perform = device.back = async () => { moves++; };
    const { result, records } = await run(device, obs => {
      const [current] = obs.controls;
      if (!moves) return [action, action === 'tap' ? { target: current.ref } : {}];
      if (current.id === 'entry') device.view.controls = [control('destination', 'Text')];
      return ['finish', { evidence: current.ref, message: current.id }];
    });
    assert.equal(result.answer, 'destination');
    assert.equal(moves, 1);
    assert.deepEqual(records.map(s => s.action), [action, 'check']);
  });
}

function searchPage(term, showingResults, app = 'example.search') {
  const node = (id, role, label, y, height = 18, x = 10, width = 120) =>
    ({ ...control(id, role, { x, y, height, width }), labels: label ? [label] : [] });
  const controls = showingResults ? [
    node('', 'Text', term, 16),
    node('', 'Text', '全部', 42, 18, 10, 50),
    node('', 'Text', '图片', 42, 18, 80, 50),
    node('', 'WaterFlow', '', 70, 320),
    node('', 'Text', '黑神话的故事', 95),
  ] : [
    { ...node(term === '旧词' ? '' : 'redrawn', 'TextInput', term, 10, 25),
      editable: true, value: term, focused: true },
    node('', 'Text', '搜索', 10, 25, 150, 45),
    node('', 'Text', term + '攻略', 55),
  ];
  return { app, window: 'main', width: 200, height: 400, rotation: 0, controls };
}

function searchPhone({ auto, error = true } = {}) {
  const actions = [];
  return {
    actions, view: searchPage('旧词', false),
    async snapshot() { return structuredClone(this.view); },
    async perform(step) {
      actions.push(step.kind);
      if (step.kind === 'input') {
        this.view = searchPage(step.text, auto);
        if (error) throw Error('INPUT_NOT_VERIFIED');
      } else if (step.kind === 'tap') this.view = searchPage('黑神话', true);
    },
  };
}

const searchOptions = { platform: 'harmony', user: '打开阅读器，搜索黑神话' };
function ordinarySearch(obs) {
  const target = obs.controls.find(c => c.editable);
  if (target?.value === '旧词') return ['input_text', { target: target.ref, text: '黑神话' }];
  if (target) return ['tap', { target: obs.controls.find(c => c.label === '搜索').ref }];
  return ['finish', { evidence: obs.controls.find(c => c.label === '黑神话的故事').ref, message: '已搜索黑神话。' }];
}

for (const auto of [true, false]) {
  test('direct search confirms a static result, auto-submit=' + auto, async () => {
    const device = searchPhone({ auto });
    const { result, records } = await run(device, ordinarySearch, false, searchOptions);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(device.actions, auto ? ['input'] : ['input', 'tap']);
    assert.deepEqual(records.map(s => s.action), auto ? ['check'] : ['verifiedSearch', 'check']);
    if (!auto) assert.equal(records[0].query, '黑神话');
  });
}

test('the host does not invent a search receipt or require one when the model reports a field or suggestion', async () => {
  for (const error of [true, false]) {
    const device = searchPhone({ error });
    device.view.controls[0].id = 'redrawn';
    const { result, records } = await run(device, obs => {
      if (!device.actions.length) return ordinarySearch(obs);
      return ['finish', { evidence: obs.controls.find(c => c.editable).ref, message: '现在只看到输入框和联想词。' }];
    }, false, searchOptions);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.answer, '现在只看到输入框和联想词。');
    assert.deepEqual(device.actions, ['input']);
    assert.ok(!records.some(r => r.action === 'verifiedSearch'));
  }
});

test('ordinary search checks the query at dispatch and cannot submit a different or repeated query', async t => {
  for (const changed of ['wrong', 'unreadable', 'unchanged']) {
    const device = searchPhone();
    device.perform = async step => {
      device.actions.push(step.kind);
      device.view = searchPage('黑神话', false);
      if (step.kind === 'input') throw Error('INPUT_NOT_VERIFIED');
    };
    const { result, records } = await run(device, obs => {
      if (device.actions.length && changed === 'wrong') device.view = searchPage('另一个词', false);
      if (device.actions.length && changed === 'unreadable') device.view.controls[0].value = undefined;
      return ordinarySearch(obs);
    }, false, { ...searchOptions, clock: expireAfter(t, 4) });
    assert.equal(result.status, 'failed');
    assert.deepEqual(device.actions, changed === 'unchanged' ? ['input', 'tap'] : ['input']);
    assert.deepEqual(records, []);
  }
});

test('an automatic transition does not add a submit step to a typing-only recording', async t => {
  const device = searchPhone({ auto: true });
  const { records, result } = await run(device, ordinarySearch, false,
    { ...searchOptions, user: '只输入黑神话，不提交', clock: expireAfter(t, 4) });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(device.actions, ['input']);
  assert.deepEqual(records.map(step => step.action), ['check']);
});

test('a verified search remains settled after opening a result for a follow-up', async () => {
  const device = searchPhone();
  const perform = device.perform.bind(device);
  device.perform = async step => {
    if (device.actions.length < 2) return perform(step);
    device.actions.push(step.kind);
    device.view.controls = [control('detail', 'Text')];
  };
  const { result, records } = await run(device, obs => {
    if (device.actions.length < 2) return ordinarySearch(obs);
    if (device.actions.length === 2) return ['tap', { target: obs.controls.find(c => c.label === '黑神话的故事').ref }];
    return ['finish', { evidence: obs.controls[0].ref, message: '已打开详情。' }];
  }, false, { ...searchOptions, user: '搜索黑神话，然后打开黑神话的故事' });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(records.map(step => step.action), ['verifiedSearch', 'tap', 'check']);
});

test('an unresolved edit survives navigation and changed refs while another app remains editable', async () => {
  const device = phone([field('', '', ['搜索']), control('leave', 'Button')]);
  device.snapshot = async () => structuredClone(device.view);
  const writes = [];
  const originalApp = device.view.app;
  device.perform = async (step, current, node) => {
    if (step.kind === 'input') {
      writes.push(current.app);
      if (current.app === originalApp) throw Error('INPUT_NOT_VERIFIED');
      device.view.controls = [{ ...node, value: step.text }, control('return', 'Button')];
    } else if (node.id === 'leave') {
      device.view.app = 'example.notes';
      device.view.controls = [field('note')];
    } else {
      assert.equal(node.id, 'return');
      device.view.app = originalApp;
      device.view.controls = [control('heading', 'Button'), field('', '', ['输入关键字'])];
    }
  };
  let firstRef;
  let decisions = 0;
  const { result, records, events } = await run(device, (obs) => {
    const target = obs.controls.find((c) => c.editable);
    switch (++decisions) {
      case 1:
        firstRef = target.ref;
        return typeQuery(target);
      case 2:
        return ['tap', { target: obs.controls.find((c) => c.id === 'leave').ref }];
      case 3:
        return typeQuery(target);
      case 4:
        return ['tap', { target: obs.controls.find((c) => c.id === 'return').ref }];
      case 5:
        assert.notEqual(target.ref, firstRef);
        return typeQuery(target);
      case 6:
        return ['stop_task', { message: '已返回搜索页，请核对搜索框。' }];
      default:
        assert.fail('Expected the model to finish after the suppressed repeat');
    }
  });
  assert.equal(result.replyRequested, false);
  assert.deepEqual(writes, [originalApp, 'example.notes']);
  assert.ok(events.includes('INPUT_ALREADY_ATTEMPTED'));
  assert.deepEqual(records.filter((s) => s.action === 'input').map((s) => s.id), ['note']);
});

test('a distinct named field in the same app remains editable after an unverified write', async () => {
  const device = phone([field('first'), field('second')]);
  const writes = [];
  device.perform = async (step, current, node) => {
    writes.push(node.id);
    if (node.id === 'first') throw Error('INPUT_NOT_VERIFIED');
    device.view.controls = [{ ...node, value: step.text }];
  };
  const { result, records } = await run(device, (obs) => {
    const target = obs.controls.find((c) => c.id === (writes.length ? 'second' : 'first'));
    return target.value === query
      ? ['finish', { evidence: target.ref, message: '第二个字段已填写。' }]
      : typeQuery(target);
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(writes, ['first', 'second']);
  assert.deepEqual(records.filter((s) => s.action === 'input').map((s) => s.id), ['second']);
});

test('repeated attempts at an unverified edit stop early with only one device write', async t => {
  const device = phone([field('query')]);
  let writes = 0;
  device.perform = async () => {
    writes++;
    throw Error('INPUT_NOT_VERIFIED');
  };
  const { result, records, events } = await run(device, (obs) => typeQuery(obs.controls[0]),
    false, { clock: expireAfter(t, 7) });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'INPUT_ALREADY_ATTEMPTED');
  assert.equal(result.modelCalls, 6);
  assert.equal(writes, 1);
  assert.ok(events.includes('INPUT_ALREADY_ATTEMPTED'));
  assert.deepEqual(records, []);
});

test('input already containing the requested value is observed without rewriting it', async () => {
  const device = phone([field('query', query)]);
  let decisions = 0;
  const { result, records, events } = await run(device, (obs) =>
    ++decisions === 1
      ? typeQuery(obs.controls[0])
      : ['finish', { evidence: obs.controls[0].ref, message: '已核对搜索词。' }],
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(events[0], 'observed');
  assert.ok(records.every((s) => s.action === 'check' && s.reading.value === query));
});

test('an input with an unknown dispatch outcome stops before a second decision', async () => {
  const device = phone([field('query')]);
  device.perform = async () => { throw Error('ACTION_OUTCOME_UNKNOWN: TEXT_DRIVER_ERROR'); };
  const { result, records } = await run(device, (obs) => typeQuery(obs.controls[0]));
  assert.equal(result.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(records, []);
});

test('a sensitive screen or unconfirmed action stops dispatch immediately', async () => {
  const device = phone([control('next', 'Button')]);
  device.perform = async () => {
    throw Error('ACTION_OUTCOME_UNKNOWN');
  };
  const choose = (obs) => ['tap', { target: obs.controls[0].ref }];
  const unknown = await run(device, choose);
  assert.equal(unknown.result.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(unknown.result.modelCalls, 1);
  device.view.controls[0].secret = true;
  const blocked = await run(device, choose);
  assert.equal(blocked.result.reason, 'SENSITIVE_OR_BLOCKED_SCREEN');
  assert.equal(blocked.result.modelCalls, 0);
});

test('a truncated screenshot drops the previous visual point and uses fresh native evidence', async () => {
  const device = phone([control('old_control', 'Button')]);
  const blank = await frame('#202020');
  // The PNG signature, IHDR chunk and dimensions pass geometry validation. Pixel decoding fails.
  const truncated = blank.subarray(0, 33);
  let captures = 0;
  let fallback;
  device.screenshot = async () => {
    if (++captures === 1) return blank;
    device.view.controls = [
      control('current_result', 'Button', { x: 90, y: 190, width: 20, height: 20 }),
    ];
    return truncated;
  };
  const { result, records, events } = await run(
    device,
    (obs, tools, messages) => {
      if (obs.textStatus === 'INVALID_PNG') {
        fallback = { obs, tools, messages };
        return ['finish', { evidence: obs.controls[0].ref, message: '已看到当前结果。' }];
      }
      if (tools.includes('tap_visual')) return ['tap_visual', { x: 0.5, y: 0.5, label: '打开结果' }];
      return ['inspect_screen', {}];
    },
    true,
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(fallback.obs.lastBlocker.outcome, 'INVALID_PNG');
  assert.deepEqual(
    fallback.obs.controls.map((n) => n.id),
    ['current_result'],
  );
  assert.ok(!fallback.obs.controls[0].atVisualTarget);
  assert.ok(!fallback.tools.includes('tap_visual') && !fallback.tools.includes('finish_visual'));
  assert.ok(
    !fallback.messages.some(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
    ),
  );
  assert.deepEqual(events, ['observed', 'VISUAL_TARGET_UNCLEAR', 'INVALID_PNG', 'observed']);
  assert.deepEqual(
    records,
    [{ action: 'check', id: 'current_result', role: 'Button', inApp: 'example.feed' }],
  );
});

test('a stale screenshot at the stall limit is discarded and a fresh observation can still act', async () => {
  const device = phone([control('open', 'Button')]);
  const stable = await frame('#eeeeee');
  const stale = await frame('#222222');
  let attempts = 0, capturesAtLimit = 0, transientWindow = false;
  device.snapshot = async () => {
    if (!transientWindow) return device.view;
    transientWindow = false;
    return { ...device.view, window: 'transition' };
  };
  device.screenshot = async () => {
    if (attempts === 5 && ++capturesAtLimit === 1) {
      transientWindow = true;
      return stale;
    }
    return stable;
  };
  device.perform = async (_step, view) => {
    if (++attempts <= 5) throw Error('ELEMENT_DISABLED');
    view.controls = [control('result', 'Text')];
  };
  const published = [];
  const { result, records, events } = await run(device, (obs, tools) => {
    const current = obs.controls[0];
    if (current.id === 'result') return ['finish', { evidence: current.ref, message: '已打开结果。' }];
    assert.ok(tools.includes('tap'));
    if (attempts === 5) assert.equal(capturesAtLimit, 2);
    return ['tap', { target: current.ref }];
  }, true, { preview: image => { if (image) published.push(image); } });
  assert.equal(result.status, 'succeeded');
  assert.ok(!published.some(image => image.equals(stale)));
  assert.equal(events.filter(e => e === 'STALE_OBSERVATION').length, 1);
  assert.deepEqual(records.map(s => s.action), ['tap', 'check']);
});

test('persistent stale screenshots fall back to current native controls with bounded read attempts', async () => {
  const device = phone([control('route', 'Button')]);
  const picture = await frame('#222222');
  let captures = 0, stale = false;
  device.snapshot = async () => {
    if (!stale) return device.view;
    stale = false;
    return { ...device.view, window: 'other' };
  };
  device.screenshot = async () => { captures++; stale = true; return picture; };
  const { result, records } = await run(device, (obs, tools) => {
    if (!obs.textStatus) return ['inspect_screen', {}];
    assert.equal(obs.textStatus, 'STALE_OBSERVATION');
    assert.ok(!tools.includes('tap_visual'));
    return ['finish', { evidence: obs.controls[0].ref, message: '已看到原生入口。' }];
  }, true);
  assert.equal(captures, 2);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(records.map(s => s.action), ['check']);
});

test('a disabled tap target replans to an enabled native control and records the successful action', async () => {
  const device = phone([control('first_route', 'Button')]);
  const blank = await frame('#202020');
  device.screenshot = async () => blank;
  const taps = [];
  device.perform = async (step, view, node) => {
    assert.equal(step.kind, 'tap');
    if (node.id === 'first_route') {
      view.controls = [{ ...node, enabled: false }, control('second_route', 'Button')];
      throw Error('ELEMENT_DISABLED');
    }
    taps.push(node.id);
    view.controls = [control('result', 'Text')];
  };
  const { result, records, events } = await run(
    device,
    (obs) => {
      const current = obs.controls.find((n) => n.enabled);
      if (current.id === 'result') return ['finish', { evidence: current.ref, message: '已打开。' }];
      if (current.id === 'second_route') {
        assert.equal(obs.lastBlocker.outcome, 'ELEMENT_DISABLED');
        assert.equal(obs.controls.find((n) => n.id === 'first_route').enabled, false);
      }
      return ['tap', { target: current.ref }];
    },
    true,
  );
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(taps, ['second_route']);
  assert.deepEqual(events, ['ELEMENT_DISABLED', 'dispatched', 'observed']);
  assert.deepEqual(
    records.map((s) => [s.action, s.id]),
    [
      ['tap', 'second_route'],
      ['check', 'result'],
    ],
  );
});

for (const opens of [true, false]) {
  test('new routes remain available after repeated failures, opens=' + opens, async t => {
    t.mock.method(timers, 'setTimeout', async () => {});
    const device = phone([{ ...control('entry', 'Button'), labels: ['加载中'] }]);
    const blank = await frame('#202020');
    device.screenshot = async () => blank;
    let attempts = 0;
    device.perform = async (step, view, node) => {
      attempts++;
      if (attempts === 5) view.controls = [{ ...node, labels: ['视频号'] }];
      if (attempts === 6) {
        assert.deepEqual(node.labels, ['视频号']);
        view.controls = [opens ? control('result', 'Text') : control('another', 'Button')];
        if (opens) return;
      }
      if (attempts === 7) {
        assert.equal(node.id, 'another');
        view.controls = [control('result', 'Text')];
        return;
      }
      throw Error('ELEMENT_DISABLED');
    };
    const { result, records } = await run(device, (obs, tools) => {
      const [current] = obs.controls;
      if (current.id === 'result') return ['finish', { evidence: current.ref, message: '已打开视频号。' }];
      assert.ok(tools.includes('tap'));
      return ['tap', { target: current.ref }];
    }, true);
    assert.equal(attempts, opens ? 6 : 7);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(records.map(s => [s.action, s.id]), [['tap', opens ? 'entry' : 'another'], ['check', 'result']]);
  });
}

test('a slow window transition after a tap waits for a new view without replaying the tap', async () => {
  const device = phone([control('open', 'Button')]);
  let remainingFailures = 0;
  let taps = 0;
  device.perform = async (step) => {
    assert.equal(step.kind, 'tap');
    taps++;
    device.view.controls = [control('result', 'Text')];
    remainingFailures = 3;
  };
  device.snapshot = async () => {
    if (remainingFailures > 0) {
      remainingFailures--;
      throw Error('FOREGROUND_WINDOW_AMBIGUOUS');
    }
    return device.view;
  };
  const { result, records } = await run(device, (obs) => {
    const [item] = obs.controls;
    if (item.id === 'open') return ['tap', { target: item.ref }];
    assert.equal(item.id, 'result');
    return ['finish', { evidence: item.ref, message: '结果页已打开。' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(taps, 1);
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(records.map((r) => r.action), ['tap', 'check']);
});

test('an unreadable initial view recovers after more than six attempts before any model action', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const device = phone([control('title', 'Text')]);
  let reads = 0;
  device.snapshot = async () => {
    if (++reads <= 6) throw Error('DISPLAY_ROTATION_UNAVAILABLE');
    return device.view;
  };
  const { result, records } = await run(device, obs => {
    assert.equal(reads, 7);
    return ['finish', { evidence: obs.controls[0].ref, message: '已读到标题。' }];
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(records.map(s => s.action), ['check']);
});

test('planned Android Home completes only after verification', async () => {
  const device = phone([control('player')]);
  let launcher = 'example.launcher';
  let presses = 0;
  device.goHome = async () => {
    presses++;
    device.view.app = launcher;
    return launcher;
  };
  device.foregroundApp = async () => device.view.app;
  const { result, records } = await run(device, (obs, tools) => {
    if (obs.app === launcher) return ['finish', { evidence: 'foreground', message: '现在已看到桌面。' }];
    assert.ok(tools.includes('home'));
    return ['home', {}];
  }, false, { user: '返回手机桌面，并确认当前页面' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, '现在已看到桌面。');
  assert.equal(result.modelCalls, 2);
  assert.equal(presses, 1);
  assert.deepEqual(records, [{ inApp: 'example.feed', action: 'goHome' }]);
});

test('closing a named app only succeeds when the launcher replaces the original foreground', async () => {
  const device = phone([]);
  device.view.app = 'com.tencent.mm';
  device.foregroundApp = async () => device.view.app;
  device.goHome = async () => device.view.app;
  const stayed = await run(device, assert.fail, false, { user: '关闭微信' });
  assert.equal(stayed.result.reason, 'APP_NOT_BACKGROUNDED');
  assert.deepEqual(stayed.records, []);
  device.goHome = async () => {
    device.view.app = 'test.launcher';
    return device.view.app;
  };
  const left = await run(device, assert.fail, false, { user: '关闭微信' });
  assert.equal(left.result.status, 'succeeded', left.result.reason);
  assert.deepEqual(left.records, [{ action: 'goHome', inApp: 'com.tencent.mm' }]);
});

test('Android Home continues a request that also opens settings', async () => {
  const device = phone([control('heading', 'Text')]);
  const launcher = 'example.launcher';
  const settings = 'example.settings';
  device.goHome = async () => {
    device.view.app = launcher;
    return launcher;
  };
  device.foregroundApp = async () => device.view.app;
  device.launch = async (step, guard) => {
    assert.equal(device.view.app, launcher);
    assert.equal(step.app, 'settings');
    guard(settings);
    device.view.app = settings;
    return settings;
  };
  const { result, records } = await run(device, (obs) => {
    if (obs.app === launcher) return ['launch_app', { app: 'settings' }];
    if (obs.app === settings) return ['finish', { evidence: 'foreground', message: '已打开设置。' }];
    return ['home', {}];
  }, false, { user: '返回手机桌面，然后打开设置' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 3);
  assert.equal(device.view.app, settings);
  assert.deepEqual(records.map(s => s.action), ['goHome', 'launchApp', 'check']);
});

test('standalone Android Home fails if the launcher cannot be verified', async (t) => {
  expireLaunchPoll(t);
  const device = phone([control('heading', 'Text')]);
  device.goHome = async () => 'example.launcher';
  device.foregroundApp = async () => device.view.app;
  const { result, records } = await run(device, () => ['home', {}], false, { user: '返回手机桌面' });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'APP_NOT_FOREGROUND');
  assert.deepEqual(records, []);
});

test('a stale read-only exploratory swipe does not prevent reporting a current page observation', async t => {
  for (const finish of ['finish', 'finish_visual']) {
    const device = phone([control('caption', 'Text')]);
    device.snapshot = async () => structuredClone(device.view);
    const picture = await sharp(Buffer.from('<svg width="200" height="400"><rect width="200" height="400" fill="white"/><path d="M89 190h13v23h-13z M105 190h8v10h-8z"/></svg>')).png().toBuffer();
    device.screenshot = async () => picture;
    let decisions = 0;
    const { result, records, events } = await run(device, (obs, tools) => {
      if (++decisions === 1) {
        device.view.window = 'changed';
        return ['swipe', { direction: 'down' }];
      }
      if (decisions === 2 && finish === 'finish') return ['wait', {}];
      if (finish === 'finish_visual' && !tools.includes(finish)) return ['inspect_screen', {}];
      return finish === 'finish'
        ? [finish, { message: '已查看当前页。', evidence: obs.controls[0].ref }]
        : [finish, { message: '已查看当前页。', x: 0.5, y: 0.5 }];
    }, true, { clock: expireAfter(t, 3), intent: { observeOnly: false, readOnly: true, requested: [] } });
    assert.equal(result.status, 'succeeded', JSON.stringify({ finish, events, result }));
    assert.equal(result.answer, '已查看当前页。');
    assert.deepEqual(records.map(s => s.action), finish === 'finish' ? ['pause', 'check'] : ['checkImage']);
    assert.ok(decisions <= 3);
  }
});

test('a read-only result can finish using a control without dispatching a gesture', async () => {
  const { result, records } = await run(phone([control('caption', 'Text')]), obs =>
    ['finish', { message: '已看到标题。', evidence: obs.controls[0].ref }]);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(records.map(s => s.action), ['check']);
});

test('only a fresh model decision retries a rejected read-only swipe', async t => {
  for (const retry of [false, true]) {
    const device = phone([control('open', 'Button')]);
    device.snapshot = async () => structuredClone(device.view);
    const sent = [];
    device.perform = async (step) => { sent.push(step.kind); };
    let decisions = 0;
    const { result } = await run(device, (obs) => {
      decisions++;
      if (decisions === 1) {
        device.view.window = 'new';
        return ['swipe', { direction: 'down' }];
      }
      if (decisions === 2) return ['tap', { target: obs.controls[0].ref }];
      if (decisions === 3 && retry) return ['swipe', { direction: 'down' }];
      return ['finish', { message: '已核对。', evidence: obs.controls[0].ref }];
    }, false, { clock: expireAfter(t, 4), intent: { observeOnly: false, readOnly: true, requested: [] } });
    assert.deepEqual(sent, retry ? ['tap', 'swipe'] : ['tap']);
    assert.equal(result.status, 'succeeded');
  }
});

test('after a swipe, a newly observed native caption can verify the result without another screenshot', async () => {
  const caption = { ...control('caption', 'Text'), labels: ['第一条'] };
  const device = phone([caption]);
  const picture = await frame('#202020');
  let screenshots = 0, decisions = 0;
  device.screenshot = async () => { screenshots++; return picture; };
  device.perform = async (step) => {
    assert.equal(step.kind, 'swipe');
    device.view.controls = [{ ...caption, labels: ['第二条'] }];
  };
  const { result, records } = await run(device, (obs, tools) => {
    if (++decisions === 1) return ['inspect_screen', {}];
    if (decisions === 2) return ['swipe', { direction: 'up' }];
    assert.ok(tools.includes('inspect_screen'));
    assert.ok(!tools.includes('finish_visual'));
    const title = obs.controls.find(n => n.label === '第二条');
    return ['finish', { message: '已到第二条。', evidence: title.ref }];
  }, true);
  assert.equal(result.status, 'succeeded');
  assert.equal(screenshots, 1);
  assert.deepEqual(records.map(s => s.action), ['swipe', 'check']);
  assert.equal(records.at(-1).reading.label, '第二条');
});

test('layout jitter alone does not authorize a second identical swipe on an unchanged item', async t => {
  const device = phone([{ ...control('caption', 'Text'), labels: ['同一条'] }]);
  device.snapshot = async () => structuredClone(device.view);
  let moves = 0;
  device.perform = async () => { moves++; device.view.controls[0].bounds.y++; };
  const { result } = await run(device, () => ['swipe', { direction: 'up' }], false, { clock: expireAfter(t, 7) });
  assert.equal(moves, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'NO_PROGRESS');
  assert.equal(result.modelCalls, 7);
});

test('real scrolling still permits another swipe when the visible labels are unchanged', async () => {
  const device = phone([{ ...control('caption', 'Text'), labels: ['同一段长文'] }]);
  device.snapshot = async () => structuredClone(device.view);
  let moves = 0;
  device.perform = async () => { moves++; device.view.controls[0].bounds.y += 40; };
  const { result } = await run(device, obs =>
    moves === 2 || obs.lastBlocker
      ? ['finish', { message: '已读。', evidence: obs.controls[0].ref }]
      : ['swipe', { direction: 'down' }]);
  assert.equal(result.status, 'succeeded');
  assert.equal(moves, 2);
});

test('a new native caption still permits a requested visual inspection', async () => {
  const caption = { ...control('caption', 'Text'), labels: ['第一条'] };
  const device = phone([caption]);
  const picture = await frame('#202020');
  device.screenshot = async () => picture;
  device.perform = async () => { device.view.controls = [{ ...caption, labels: ['第二条'] }]; };
  let decisions = 0;
  const { result } = await run(device, (obs, tools) => {
    if (++decisions === 1) return ['swipe', { direction: 'up' }];
    if (decisions === 2) {
      assert.ok(obs.newLabelRefs.includes(obs.controls[0].ref));
      return ['inspect_screen', {}];
    }
    assert.ok(tools.includes('finish_visual'));
    return ['finish', { message: '已核对。', evidence: obs.controls[0].ref }];
  }, true);
  assert.equal(result.status, 'succeeded');
  assert.equal(decisions, 3);
});

test('a verified preview rechecks the window after its screenshot and recaptures a changed window', async () => {
  const device = phone([control('caption', 'Text')]);
  device.view.screen = { page: 'other', marker: '' };
  const before = structuredClone(device.view);
  let snapshots = 0, images = 0;
  const picture = await frame('#202020');
  device.snapshot = async () => { snapshots++; return structuredClone(device.view); };
  device.screenshot = async () => { images++; return picture; };
  device.view.controls[0].labels = ['新标题'];
  const current = await captureView(device, 'android:test', before);
  assert.equal(snapshots, 1);
  assert.equal(images, 1);
  assert.equal(current.metadata.controlsChangedDuringCapture, true);
  device.view.window = 'new window';
  const moved = await captureView(device, 'android:test', before);
  assert.equal(snapshots, 4);
  assert.equal(images, 3);
  assert.equal(moved.before.window, 'new window');
});

test('a write to a different editable field cannot settle a rejected input to an existing field', async t => {
  const device = phone([field('first'), field('second')]);
  let decisions = 0;
  device.perform = async (step, _view, node) => {
    assert.equal(step.kind, 'input');
    if (node.id === 'first') throw Error('INPUT_TARGET_CHANGED');
    node.value = step.text;
  };
  const { result, records, events } = await run(device, (obs) => {
    if (++decisions <= 2) return typeQuery(obs.controls.find(c => c.id === (decisions === 1 ? 'first' : 'second')));
    return ['finish', { evidence: obs.controls.find(c => c.id === 'second').ref, message: '已完成输入。' }];
  }, false, { clock: expireAfter(t, 4) });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'INPUT_TARGET_CHANGED');
  assert.ok(events.includes('INPUT_TARGET_CHANGED'));
  assert.deepEqual(records.map(r => r.id), ['second']);
});

test('a failed visual tap is not recorded when the model answers from native evidence', async t => {
  const device = phone([control('unchanged', 'Button')]);
  const blank = await frame('#202020');
  let reads = 0;
  device.screenshot = async () => ++reads === 1 ? blank : blank.subarray(0, 33);
  const { result, records, events } = await run(device, (obs, tools) => {
    if (obs.textStatus === 'INVALID_PNG')
      return ['finish', { evidence: obs.controls[0].ref, message: '已看到控件。' }];
    if (tools.includes('tap_visual')) return ['tap_visual', { x: 0.5, y: 0.5, label: '打开结果' }];
    return ['inspect_screen', {}];
  }, true, { clock: expireAfter(t, 4) });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, '已看到控件。');
  assert.ok(events.includes('VISUAL_TARGET_UNCLEAR'));
  assert.deepEqual(records.map(s => s.action), ['check']);
});
