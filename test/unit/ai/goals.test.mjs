import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationGoals, conversationSearch } from '../../../dist/ai/conversation/goals.js';

function toggle(name, checked, role = 'android.widget.Switch') {
  return {
    id: name.toLowerCase().replaceAll(' ', '_'), labels: [name], checked, role,
    editable: false, secret: false, enabled: true, focused: false,
    bounds: { x: 10, y: 10, width: 70, height: 30 },
  };
}
function screen(controls = [], app = 'com.android.settings') {
  return { app, window: 'main', width: 200, height: 400, rotation: 0, controls };
}

test('named switch goals require the requested value and produce a recordable live reading', () => {
  for (const [platform, role, label, instruction, expected] of [
    ['android', 'android.widget.Switch', '夜间模式', '打开夜间模式', true],
    ['harmony', 'Toggle', '夜间模式', '请帮我把夜间模式关闭', false],
    ['ios', 'XCUIElementTypeSwitch', '通知', '将通知开关设为开启', true],
    ['ios', 'XCUIElementTypeSwitch', 'Night Mode', 'Set Night Mode to off', false],
    ['harmony', 'Toggle', 'Night Mode', 'Turn on Night Mode', true],
    ['android', 'android.widget.SwitchCompat', 'Notifications', 'Turn notifications on', true],
    ['android', 'android.widget.Switch', 'Auto Sync', 'Disable Auto Sync', false],
  ]) {
    const goals = new ConversationGoals(instruction, platform);
    const target = toggle(label, !expected, role), other = toggle('Other', expected, role);
    const view = screen([target, other]);
    goals.observe(view);
    assert.equal(goals.verify(view).reason, 'SWITCH_STATE_UNVERIFIED', instruction);
    assert.equal(goals.blocksTap(view, other), true);
    assert.equal(goals.blocksTap(view, target), false);
    target.checked = expected;
    // Another actor can change the switch between the observation and dispatch.
    assert.equal(goals.blocksTap(view, target), true);
    const result = goals.verify(view);
    assert.equal(result.reason, undefined);
    assert.deepEqual(result.checks, [{ node: target, selector: { id: target.id, role } }]);
    assert.match(result.answer, expected ? /开启| is on\./ : /关闭| is off\./);
    assert.equal(goals.blocksTap(view, target), true);
    target.checked = !expected;
    assert.equal(goals.verify(view).reason, 'SWITCH_STATE_UNVERIFIED');
  }
});

test('status questions never authorize tapping a switch, even without a read-only qualifier', () => {
  for (const [user, name] of [
    ['只查看夜间模式状态，不要修改', '夜间模式'], ['夜间模式开了吗？', '夜间模式'],
    ['检查夜间模式是否开启', '夜间模式'], ['只读夜间模式状态', '夜间模式'],
    ['Is Night Mode on?', 'Night Mode'], ['Check the status of Night Mode', 'Night Mode'],
  ]) {
    const goals = new ConversationGoals(user, 'android');
    const node = toggle(name, false);
    const row = { ...node, role: 'Button', checked: undefined };
    const view = screen([node, row]);
    assert.equal(goals.blocksTap(view, node), true, user);
    assert.equal(goals.blocksTap(view, row), true);
    assert.match(goals.verify(view).answer, /关闭| is off\./);
    assert.equal(goals.verify(screen()).reason, 'SWITCH_STATE_UNVERIFIED');
  }
});

test('ambiguous switches, missing booleans and irrelevant evidence cannot authorize a change or a finish', () => {
  for (const nodes of [
    [toggle('夜间模式', false), toggle('夜间模式', true)],
    [toggle('夜间模式', undefined)], [toggle('夜间模式', 'false')], [toggle('其他夜间模式', true)],
  ]) {
    const goals = new ConversationGoals('打开夜间模式', 'android');
    const view = screen(nodes);
    assert.ok(goals.blocksTap(view, nodes[0]));
    assert.equal(goals.verify(view, { bluetooth: true }).reason, 'SWITCH_STATE_UNVERIFIED');
  }
});

test('ordinary searches require a host-confirmed query and do not consume follow-up actions', () => {
  for (const [request, query] of [
    ['搜索猫咪', '猫咪'], ['在抖音搜索猫咪，然后打开设置', '猫咪'],
    ['请在抖音里搜索「猫咪，打开设置」', '猫咪，打开设置'],
    ['搜索黑神话并读出第一条结果', '黑神话'], ['输入「橘猫」并点击搜索', '橘猫'],
    ['Search for information', 'information'], ['Search for “A and B” and return home', 'A and B'],
    ['Search for "Turn off Night Mode" and read the first result', 'Turn off Night Mode'],
  ]) {
    assert.equal(conversationSearch(request)?.query, query, request);
    const goals = new ConversationGoals(request, 'android');
    const view = screen([toggle('Night Mode', false)], 'com.ss.android.ugc.aweme');
    assert.equal(goals.verify(view).reason, 'SEARCH_NOT_SUBMITTED', request);
    assert.equal(goals.verify(view, { search: query + 'x' }).reason, 'SEARCH_NOT_SUBMITTED');
    goals.observe(view, { search: query });
    assert.equal(goals.progress.completed.length, 1);
    assert.equal(goals.progress.remaining.length, /然后打开设置|return home/.test(request) ? 1 : 0);
  }
});

test('ambiguous, negated, and quoted mentions do not create unrelated goals', () => {
  for (const user of ['打开蓝牙设置', '打开通知', '打开书架', '打开搜索框', '搜索按钮', '不要搜索猫咪', '搜索一下', 'Search for',
    '查看订单状态', '只输入黑神话，不提交', '运行脚本「打开设置，然后关闭蓝牙」',
    'check location', 'Search history', 'Do not turn Night Mode on', 'Type “turn on Night Mode”']) {
    assert.equal(new ConversationGoals(user, 'android').progress, undefined, user);
  }
});

test('search receipts must belong to the named app, even after returning from another app', () => {
  for (const request of ['在抖音里搜索猫咪', '打开抖音，然后搜索猫咪']) {
    const goals = new ConversationGoals(request, 'android');
    const view = screen([], 'com.ss.android.ugc.aweme');
    goals.observe(view);
    assert.equal(goals.verify(view, { search: '猫咪', searchApp: 'another.app' }).reason, 'SEARCH_NOT_SUBMITTED');
    assert.equal(goals.completedSearch, undefined);
    assert.equal(goals.verify(view, { search: '猫咪', searchApp: view.app }).reason, undefined);
    assert.equal(goals.completedSearch, '猫咪');
  }
});

test('app evidence must identify the foreground app, including Settings on a vendor build', () => {
  const goals = new ConversationGoals('打开设置', 'android');
  const other = screen([], 'com.example.settings');
  assert.equal(goals.verify(other, { bluetooth: true }).reason, 'APP_NOT_FOREGROUND');
  assert.equal(goals.verify(other, { launch: { app: 'com.android.settings', name: 'settings' } }).reason,
    'APP_NOT_FOREGROUND');
  assert.equal(goals.verify(other, { launch: { app: other.app, name: 'settings' } }).reason, undefined);
  assert.equal(goals.verify(screen()).reason, undefined);
  const app = new ConversationGoals('打开相册', 'android');
  const gallery = screen([], 'com.example.gallery');
  assert.equal(app.verify(screen()).reason, 'APP_NOT_FOREGROUND');
  assert.equal(app.verify(gallery, { launch: { app: gallery.app, name: '相册' } }).reason, undefined);
  assert.equal(app.verify(screen()).reason, 'APP_NOT_FOREGROUND');
});

test('ordered checkpoints survive navigation and resume, without restoring stale final evidence or targets', () => {
  const user = '打开设置，然后开启夜间模式，再关闭蓝牙，返回桌面';
  const goals = new ConversationGoals(user, 'android');
  const night = toggle('夜间模式', false), bluetooth = toggle('蓝牙', true);
  const view = screen([night, bluetooth]);
  goals.observe(view);
  assert.deepEqual(goals.progress, { completed: ['打开设置'], remaining: ['开启夜间模式', '关闭蓝牙', '返回桌面'] });
  assert.equal(goals.blocksTap(view, bluetooth), true);
  night.checked = true;
  goals.observe(view);
  assert.equal(goals.blocksTap(view, bluetooth), false);
  bluetooth.checked = false;
  goals.observe(view);
  const state = JSON.parse(JSON.stringify(goals.snapshot()));
  assert.deepEqual(state.remaining, ['返回桌面']);
  assert.doesNotMatch(JSON.stringify(state), /bounds|selector|ref|window/);
  const resumed = new ConversationGoals(user, 'android', state);
  const home = screen([], 'example.launcher');
  assert.equal(resumed.verify(home).reason, 'APP_NOT_FOREGROUND');
  assert.equal(resumed.verify(home, { home: home.app }).reason, undefined);
  const again = new ConversationGoals(user, 'android', resumed.snapshot());
  assert.equal(again.verify(home).reason, 'APP_NOT_FOREGROUND');
  night.checked = false;
  assert.equal(again.verify(view).reason, 'SWITCH_STATE_UNVERIFIED');
  assert.equal(new ConversationGoals('打开设置，返回桌面', 'android', state).progress.completed.length, 0);
  state.readings[1] = false;
  assert.deepEqual(new ConversationGoals(user, 'android', state).progress.completed, ['打开设置']);
});
