import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { discoverChatSkills, resolveChatSkill } from '../../../dist/api/chat-skills.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';
import { conversationSkills } from '../../../dist/service/runs/workflows.js';
import { harmonyView, xmlControls } from '../../../dist/perception/layout/native.js';
import { parseStep } from '../../../dist/cli/steps.js';

const catalog = new SkillCatalog(join(skillFixtures, 'absent'), skillFixtures);
const grant = { permissions: ['scripts:read'] };
const button = (id, label) => ({
  id, role: 'Button', labels: [label], enabled: true, clickable: true, secret: false, editable: false,
  focused: false, bounds: { x: 20, y: 100, width: 160, height: 200 },
});
const editor = () => ({ ...button('field', '正文'), focused: true, editable: true, role: 'TextInput', value: '早晨' });
const copy = () => ({ ...button('copy', '复制'), role: 'MenuItem' });
const platforms = ['android', 'ios', 'harmony'];

function fixture(platform, controls = [button('item', '项目')], decideAgain = false) {
  const signal = AbortSignal.timeout(7000);
  const page = { app: 'example.memo', window: 'main', width: 201, height: 401, rotation: 0, controls };
  const actions = [], saved = [], offers = [];
  const device = {
    snapshot: async () => structuredClone(page),
    async perform(step, _view, node) {
      actions.push(step);
      if (step.kind === 'input') page.controls[0].value = (step.replace ? '' : node.value) + step.text;
      else page.controls = [button('result', '操作后的页面')];
    },
    screenshot: assert.fail, foregroundApp: async () => page.app,
    close: assert.fail, launch: assert.fail, back: assert.fail, move: assert.fail, observe: assert.fail,
  };
  const skills = conversationSkills({
    run: { device, signal, platform, row: { principal: '{}', id: 'test', deviceId: 'phone' } },
    resources: { chatSkills: () => ({
      discover: query => discoverChatSkills({}, grant, catalog, platform, query),
      resolve: item => resolveChatSkill({}, grant, catalog, platform, item),
    }) },
    results: { roundSteps() {} }, check() {}, progress() {},
    recording: { remaining: () => 20, confirm: steps => saved.push(...steps) },
  });
  const chat = (user, select = assert.fail) => runConversation(device, platform + ':phone', platform, [{ user }],
    async (messages, tools, _deadline, count) => {
      count();
      const obs = JSON.parse(messages.at(-1).content);
      offers.push({ obs, tools });
      const [name, args] = offers.length === 1 || (decideAgain && offers.length === 2) ? ['run_skill', select(obs)] :
        offers.length === (decideAgain ? 3 : 2) && obs.lastSkill ? ['finish', { evidence: obs.controls[0].ref, message: '操作完成' }] :
          ['ask_user', { message: '请核对' }];
      return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
        function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
    }, signal, async step => saved.push(step), () => {}, () => true, undefined, false, undefined, undefined, skills);
  const replay = async () => {
    const script = await compileScript(JSON.parse(JSON.stringify({ platform, steps: saved })), platform);
    return executeRound(device, platform + ':replay', { script }, signal);
  };
  return { device, page, actions, saved, offers, chat, replay };
}

const point = { x: 0.5, y: 0.5 };
const path = { fromX: 0.4, fromY: 0.65, toX: 0.6, toY: 0.35 };
for (const platform of platforms) {
  test(platform + ' binds only the requested touch geometry and replays guarded gestures once', async () => {
    for (const [message, id, args, kind] of [
      ['长按项目', 'long-press', point, 'longPress'], ['双击项目', 'double-tap', point, 'doubleTap'],
      ['拖动项目', 'drag', path, 'drag'], ['局部滚动', 'local-scroll', path, 'swipe'],
      ['精准滑动', 'precise-swipe', { ...path, durationMs: 1200 }, 'swipe'],
    ]) {
      const f = fixture(platform);
      const result = await f.chat(message, obs => {
        const { x, y, rect } = obs.controls[0];
        assert.deepEqual({ x, y }, point);
        assert.equal(rect.length, 4);
        assert.deepEqual(obs.skills[0].gestureFields.sort(), Object.keys(args).sort());
        return { skillId: 'omu.' + id, skillVersion: 1, ...args };
      });
      assert.equal(result.status, 'succeeded', message + ' ' + result.reason);
      assert.deepEqual(f.saved.map(s => s.action), [kind, 'check']);
      assert.equal(f.saved[0].screen.anchors[0].id, 'item');
      assert.equal(f.saved[0].inApp, 'example.memo');
      assert.equal(f.offers[1].obs.lastSkill.needsScreen, true);
      assert.ok(f.offers[1].tools.every(t => t.function.name !== 'run_skill'));
      f.page.controls = [button('item', '项目')];
      assert.equal((await f.replay()).status, 'succeeded');
      assert.equal(f.actions.length, 2);
      assert.deepEqual(f.actions[1], f.actions[0]);
    }
  });

  test(platform + ' edits a focused field without submitting and records the old value for replay', async () => {
    for (const [message, id, expected] of [
      ['在输入框末尾追加「 去公园」', 'append-text', '早晨 去公园'],
      ['把输入框内容替换为「打开设置」', 'replace-text', '打开设置'],
      ['清空输入框', 'clear-text', ''],
    ]) {
      const f = fixture(platform, [editor()]);
      const result = await f.chat(message, obs => {
        assert.deepEqual(obs.skills.map(s => s.id), ['omu.' + id]);
        assert.equal(obs.skills[0].skillArgs, undefined);
        return { skillId: obs.skills[0].id, skillVersion: 1 };
      });
      assert.equal(result.status, 'succeeded', result.reason);
      assert.deepEqual(f.actions.map(s => s.kind), ['input']);
      assert.equal(f.page.controls[0].value, expected);
      assert.equal(f.saved[0].reading.value, '早晨');
      assert.equal(f.saved[0].id, 'field');
      f.page.controls = [editor()];
      assert.equal((await f.replay()).status, 'succeeded');
      assert.equal(f.page.controls[0].value, expected);
    }
  });

  test(platform + ' selects only a visible, unique edit command with no clipboard access', async () => {
    for (const [command, label] of [['copy', '复制'], ['selectAll', 'Select All'], ['cut', '剪切'], ['paste', '粘贴']]) {
      const f = fixture(platform, [editor(), { ...copy(), labels: [label] }]);
      const result = await f.chat('运行 omu.edit-menu@1 ' + JSON.stringify({ command }));
      assert.equal(result.status, 'succeeded', result.reason);
      assert.equal(result.modelCalls, 0);
      assert.deepEqual(f.actions.map(s => s.kind), ['tap']);
      assert.equal(f.saved[0].action, 'editMenu');
      assert.equal(f.saved[0].commandName, command);
      assert.equal(f.saved[0].screen.editor.id, 'field');
      f.page.controls = [editor(), { ...copy(), labels: [label] }];
      assert.equal((await f.replay()).status, 'succeeded');
    }
    const f = fixture(platform, [copy()]);
    const result = await f.chat('在编辑菜单中点击复制', () => ({ skillId: 'omu.edit-menu', skillVersion: 1 }));
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(f.actions.length, 1);
  });

  test(platform + ' cursor tap is constrained to the focused editor and replays as a cursor step', async () => {
    const f = fixture(platform, [editor()]);
    const result = await f.chat('移动光标', () => ({ skillId: 'omu.place-cursor', skillVersion: 1, ...point }));
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(f.saved[0].action, 'placeCursor');
    assert.equal(f.saved[0].screen.editor.id, 'field');
    assert.deepEqual(f.actions, [{ kind: 'tap', point }]);
    f.page.controls = [editor()];
    assert.equal((await f.replay()).status, 'succeeded');
    for (const controls of [[editor(), button('clear', '清除')], [{ ...editor(), focused: false }],
      [{ ...editor(), bounds: { x: 0, y: 0, width: 80, height: 20 } }]]) {
      const blocked = fixture(platform, controls);
      await blocked.chat('运行 omu.place-cursor@1 {"x":"0.5","y":"0.5"}');
      assert.deepEqual(blocked.actions, []);
    }
  });
}

test('a replay cannot paste into a different focused editor with the same bounds', async t => {
  const f = fixture('android', [editor(), button('paste', '粘贴')]);
  assert.equal((await f.chat('运行 omu.edit-menu@1 {"command":"paste"}')).status, 'succeeded');
  f.page.controls = [{ ...editor(), id: 'another' }, button('paste', '粘贴')];
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock += 10000);
  assert.equal((await f.replay()).reason, 'RECORDING_STATE_MISMATCH');
  assert.equal(f.actions.length, 1);
});

test('CLI and script steps agree on gesture geometry and allowed editing commands', async () => {
  const args = ['--device', 'android:demo'];
  for (const kind of ['longPress', 'doubleTap', 'placeCursor']) {
    const { step } = await parseStep(kind, [...args, '--x', '0.5', '--y', '0.5']);
    assert.equal(step.kind, kind);
    assert.deepEqual(step.point, point);
  }
  const { step } = await parseStep('drag', [...args, '--from-x', '0', '--from-y', '0', '--to-x', '1', '--to-y', '1']);
  assert.equal(step.duration, 600);
  assert.deepEqual((await parseStep('editMenu', [...args, '--command-name', 'paste'])).step,
    { kind: 'editMenu', commandName: 'paste' });
  await assert.rejects(parseStep('editMenu', [...args, '--command-name', 'send']), /INVALID_STEP_ARGUMENT/);
  await assert.rejects(parseStep('drag', [...args, '--duration-ms', '40']), /OPTION_NOT_SUPPORTED_FOR_STEP/);
});

test('a stale target or ungrounded gesture does not reach the driver', async () => {
  for (const mode of ['stale', 'outside', 'delete', 'extra', 'missing']) {
    const f = fixture('android', [button('item', mode === 'delete' ? '删除' : '项目')]);
    const result = await f.chat('长按项目', () => {
      if (mode === 'stale') f.page.controls = [button('new', '另一个页面')];
      const coordinates = mode === 'outside' ? { x: 0.01, y: 0.01 } : mode === 'missing' ? {} : point;
      return { skillId: 'omu.long-press', skillVersion: 1, ...coordinates, ...(mode === 'extra' && { text: 'data' }) };
    });
    if (mode === 'delete') {
      assert.equal(result.status, 'succeeded');
      assert.equal(f.actions.length, 1);
      continue;
    }
    assert.notEqual(result.status, 'succeeded', mode);
    assert.deepEqual(f.actions, [], mode);
    assert.deepEqual(f.saved, [], mode);
  }
});

test('a gesture without visible change cannot finish using an old control and is never retried', async () => {
  const f = fixture('android');
  f.device.perform = async step => f.actions.push(step);
  const result = await f.chat('双击项目', () => ({ skillId: 'omu.double-tap', skillVersion: 1, ...point }));
  assert.equal(result.reason, 'SKILL_EFFECT_UNVERIFIED');
  assert.equal(f.actions.length, 1);
});

test('a moving control triggers a new model decision before dispatch, never a second write', async () => {
  const f = fixture('ios', undefined, true);
  const result = await f.chat('长按项目', obs => {
    const { x, y } = obs.controls[0];
    if (f.offers.length === 1) f.page.controls[0].bounds.y = 180;
    return { skillId: 'omu.long-press', skillVersion: 1, x, y };
  });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(f.offers.length, 3);
  assert.deepEqual(f.actions, [{ kind: 'longPress', duration: 800, point: { x: 0.5, y: 0.7 } }]);
});

test('ambiguous, unavailable or protected editors and unrelated Copy buttons are rejected', async () => {
  for (const controls of [[copy(), copy()], [button('copy', '复制')], [editor()]]) {
    const f = fixture('ios', controls);
    assert.notEqual((await f.chat('运行 omu.edit-menu@1 {"command":"copy"}')).status, 'succeeded');
    assert.deepEqual(f.actions, []);
  }
  for (const controls of [[editor(), editor()], [{ ...editor(), focused: false }], [{ ...editor(), value: undefined }],
    [{ ...editor(), secret: true }]]) {
    const f = fixture('harmony', controls);
    assert.notEqual((await f.chat('运行 omu.append-text@1 {"text":"下一行"}')).status, 'succeeded');
    assert.deepEqual(f.actions, []);
  }
});

const chooseSkill = id => obs => {
  assert.deepEqual(obs.skills.map(s => s.id), ['omu.' + id]);
  assert.equal(obs.skills[0].skillArgs, undefined);
  return { skillId: 'omu.' + id, skillVersion: 1 };
};
const box = (id, label, y, checked) => ({
  ...button(id, label), bounds: { x: 10, y, width: 150, height: 40 }, role: 'CheckBox', checked,
});
const dialog = (label = '更新提示') => ({ ...button('overlay', label), role: 'Dialog', clickable: false });
for (const platform of platforms) {
  test(platform + ' runs a host-bound checkbox skill and replays the desired state without toggling it again', async () => {
    const f = fixture(platform, [box('music', '音乐', 60, false)]);
    f.device.perform = async step => { f.actions.push(step); f.page.controls[0].checked = true; };
    const result = await f.chat('勾选「音乐」', chooseSkill('set-checked'));
    assert.equal(result.status, 'succeeded', result.reason);
    assert.deepEqual(f.saved[0], { action: 'setChecked', label: '音乐', checked: true, inApp: 'example.memo' });
    assert.equal((await f.replay()).status, 'succeeded');
    assert.equal(f.actions.length, 1);
  });

  test(platform + ' transfers only the current value locally and rereads the original field on replay', async () => {
    const f = fixture(platform, [editor()]);
    f.device.listApps = async () => [{ name: '地图', id: 'example.maps' }];
    f.device.launch = async (step, guard) => {
      guard(step.app);
      f.page.app = step.app;
      f.page.controls = [{ ...editor(), id: 'target', focused: false, labels: ['搜索'], value: '' }];
      return step.app;
    };
    const result = await f.chat('把当前输入框的文字填入「地图」的「搜索」输入框');
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(result.modelCalls, 0);
    assert.equal(f.page.controls[0].value, '早晨');
    assert.equal(f.saved[0].action, 'handoffText');
    assert.equal(f.saved[0].screen.editor.id, 'field');
    assert.equal(JSON.stringify(f.saved).includes('早晨'), false);
    f.page.app = 'example.memo';
    f.page.controls = [{ ...editor(), value: '公园' }];
    assert.equal((await f.replay()).status, 'succeeded');
    assert.equal(f.page.controls[0].value, '公园');
    f.page.app = 'example.memo';
    f.page.controls = [{ ...editor(), id: 'different' }];
    assert.notEqual((await f.replay()).status, 'succeeded');
    assert.equal(f.page.app, 'example.memo');
    assert.deepEqual(f.actions.map(a => a.kind), ['input', 'input']);
  });

  test(platform + ' closes only the requested in-app popup, locally, then replays the semantic operation', async () => {
    for (const [query, label, action] of [['关闭弹窗', '稍后再说', 'dismissPopup'], ['跳过广告', '跳过广告', 'skipAd']]) {
      const f = fixture(platform, [dialog(), button('close', label)]);
      const result = await f.chat(query);
      assert.equal(result.status, 'succeeded', result.reason);
      assert.equal(result.modelCalls, 0);
      assert.deepEqual(f.saved, [{ action, inApp: 'example.memo' }]);
      f.page.controls = [dialog(), button('close', label)];
      assert.equal((await f.replay()).status, 'succeeded');
      assert.deepEqual(f.actions.map(s => s.kind), ['tap', 'tap']);
    }
  });
}

test('popup dismissal accepts confirmation text but still requires a unique close button', async () => {
  const close = button('close', '关闭');
  for (const prompt of ['需要授权', '确认付款', '确认删除']) {
    const f = fixture('android', [dialog(prompt), close]);
    assert.equal((await f.chat('关闭弹窗')).status, 'succeeded');
    assert.equal(f.actions.length, 1);
  }
  for (const [query, controls] of [
    ['关闭弹窗', [dialog(), close, button('another', '关闭')]],
    ['关闭弹窗', [close]], ['跳过广告', [dialog(), close]],
  ]) {
    const f = fixture('android', controls);
    assert.notEqual((await f.chat(query)).status, 'succeeded');
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.saved, []);
  }
});

test('multi-select checks the whole set first and taps only missing options', async () => {
  const command = '运行 omu.select-multiple@1 {"labels":"音乐|旅行"}';
  const incomplete = fixture('android', [box('music', '音乐', 60, false)]);
  assert.notEqual((await incomplete.chat(command)).status, 'succeeded');
  assert.deepEqual(incomplete.actions, []);
  const f = fixture('ios', [box('music', '音乐', 60, true), box('travel', '旅行', 150, false)]);
  f.device.perform = async (step, view, node) => {
    assert.equal(node.id, 'travel');
    f.actions.push(step);
    f.page.controls[1].checked = true;
  };
  const result = await f.chat(command);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal((await f.replay()).status, 'succeeded');
  assert.equal(f.actions.length, 1);
});

test('disclosure state is verified by its inverse and waiting for visible text never taps', async () => {
  const f = fixture('harmony', [button('details', '展开详情')]);
  f.device.perform = async step => { f.actions.push(step); f.page.controls[0].labels = ['收起详情']; };
  const result = await f.chat('展开分组「详情」', chooseSkill('expand-section'));
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal((await f.replay()).status, 'succeeded');
  assert.equal(f.actions.length, 1);
  const wait = fixture('ios', [button('loading', '加载完成')]);
  const ok = await wait.chat('等待文字「加载完成」出现', chooseSkill('wait-for-text'));
  assert.equal(ok.status, 'succeeded', ok.reason);
  assert.deepEqual(wait.actions, []);
});

test('native iOS checkbox readings support multi-select and absent values are never guessed', async () => {
  const rows = travel => xmlControls('ios', '<root>' + ['音乐', '旅行', '其他'].map((name, i) =>
    '<item type="XCUIElementTypeCheckBox" visible="true" x="10" y="' + (40 + i * 60) +
    '" width="180" height="40" name="box' + i + '" label="' + name + '" value="' + ['1', travel, ''][i] + '"/>'
  ).join('') + '</root>', 'example.memo', 201, 401);
  assert.deepEqual(rows('0').map(c => c.checked), [true, false, undefined]);
  const f = fixture('ios', rows('0'));
  f.device.perform = async (step, view, node) => {
    assert.equal(node.id, 'box1');
    f.actions.push(step);
    f.page.controls = rows('1');
  };
  const ok = await f.chat('运行 omu.select-multiple@1 {"labels":"音乐|旅行"}');
  assert.equal(ok.status, 'succeeded', ok.reason);
  assert.equal(f.actions.length, 1);
});

test('sliders use explicit native percentages, never infer a scale from a raw number', async () => {
  const controls = (platform, value) => {
    const bounds = '[20,50][180,80]';
    if (platform === 'harmony') return harmonyView({
      attributes: { bundleName: 'example.memo', focused: 'true', bounds: '[0,0][201,401]' },
      children: [{ attributes: { id: 'light', description: '亮度', value, type: 'Slider', bounds } }],
    }, 0).controls;
    const props = platform === 'ios'
      ? 'type="XCUIElementTypeSlider" name="light" label="亮度" x="20" y="50" width="160" height="30" visible="true"'
      : 'class="android.widget.SeekBar" resource-id="light" content-desc="亮度" bounds="' + bounds + '" package="example.memo"';
    return xmlControls(platform, '<node ' + props + ' value="' + value + '"/>', 'example.memo', 201, 401);
  };
  for (const platform of platforms) {
    assert.equal(controls(platform, '33')[0].value, undefined);
    const f = fixture(platform, controls(platform, '33%'));
    f.device.perform = async step => {
      f.actions.push(step.kind);
      f.page.controls = controls(platform, '60%');
    };
    const ok = await f.chat('运行 omu.set-slider@1 {"label":"亮度","percent":"60"}');
    assert.equal(ok.status, 'succeeded', platform + ' ' + ok.reason);
    assert.deepEqual(f.actions, ['swipe']);
    assert.equal(f.saved[0].percent, 60);
  }
});

test('picker workflows select one named visible item and record one compound step', async () => {
  const f = fixture('android', [{ ...button('city', '城市'), role: 'android.widget.Spinner' }]);
  f.device.perform = async (step, view, node) => {
    f.actions.push(node.id);
    f.page.controls = node.id === 'city' ? [{ ...button('sh', '上海'), role: 'MenuItem' }] : [button('result', '上海')];
  };
  const ok = await f.chat('在「城市」下拉框中选择「上海」', chooseSkill('pick-option'));
  assert.equal(ok.status, 'succeeded', ok.reason);
  assert.deepEqual(f.actions, ['city', 'sh']);
  assert.deepEqual(f.saved[0], { action: 'pickOption', label: '城市', option: '上海', inApp: 'example.memo' });
});

test('switch-app binds the exact installed name and records the verified foreground', async () => {
  const f = fixture('android');
  f.device.listApps = async () => [{ name: '地图', id: 'example.maps' }];
  f.device.launch = async (step, guard) => {
    guard(step.app);
    f.page.app = step.app;
    f.page.controls = [button('map', '地图')];
    return step.app;
  };
  const ok = await f.chat('切换到「地图」', chooseSkill('switch-app'));
  assert.equal(ok.status, 'succeeded', ok.reason);
  assert.equal(f.page.app, 'example.maps');
  assert.deepEqual(f.saved[0], { action: 'switchByName', appName: '地图' });
});

test('chat binds labels for list search, opening, row swipe and scrolling without a coordinate guess', async () => {
  for (const [query, skill, label, action] of [
    ['在列表中查找「地址」', 'find-in-list', '地址'],
    ['打开列表项「地址」', 'open-list-item', '地址', 'tap'],
    ['左滑列表行「地址」', 'swipe-row', '地址', 'swipe'],
    ['滚动到顶部', 'scroll-to-top', '已到顶部'],
    ['滚动到底部', 'scroll-to-bottom', '已到底部'],
  ]) {
    const f = fixture('android', [
      { ...button('row', label), role: 'ListItem', clickable: !!action, bounds: { x: 8, y: 80, width: 180, height: 60 } },
      { ...button('list', ''), role: 'List', bounds: { x: 0, y: 40, width: 200, height: 340 }, clickable: false },
    ]);
    const result = await f.chat(query, chooseSkill(skill));
    assert.equal(result.status, 'succeeded', query + ' ' + result.reason);
    assert.deepEqual(f.actions.map(s => s.kind), action ? [action] : []);
    assert.equal(f.saved[0].inApp, 'example.memo');
  }
});

test('a named field receives only the requested literal, with no submit or model override', async () => {
  const field = { ...editor(), labels: ['备注'], focused: false };
  const f = fixture('ios', [field]);
  const result = await f.chat('在「备注」输入框中填入「明天下午」', chooseSkill('fill-field'));
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(f.actions.map(a => a.text), ['明天下午']);
  const attempt = fixture('ios', [field]);
  const denied = await attempt.chat('在「备注」输入框中填入「明天下午」',
    () => ({ skillId: 'omu.fill-field', skillVersion: 1, text: '其他内容' }));
  assert.notEqual(denied.status, 'succeeded');
  assert.deepEqual(attempt.actions, []);
});

test('a source value exposed as an accessibility identifier cannot leak into a recorded handoff step', async () => {
  const f = fixture('ios', [{ ...editor(), id: '早晨' }]);
  const result = await f.chat('把当前输入框的文字填入「地图」的「搜索」输入框');
  assert.notEqual(result.status, 'succeeded');
  assert.deepEqual(f.saved, []);
  assert.deepEqual(f.actions, []);
});

test('the app switcher issues just one action and replays, without dismissing a card', async () => {
  for (const platform of platforms) {
    const f = fixture(platform);
    const result = await f.chat('打开最近任务', chooseSkill('recent-apps'));
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(f.offers[1].obs.lastSkill.needsScreen, true);
    assert.deepEqual(f.saved[0], { action: 'recentApps' });
    f.page.controls = [button('item', '项目')];
    assert.equal((await f.replay()).status, 'succeeded');
    assert.deepEqual(f.actions.map(s => s.kind), ['recentApps', 'recentApps']);
  }
});
