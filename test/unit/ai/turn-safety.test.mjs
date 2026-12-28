import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import { runConversation } from '../../helpers/intent.mjs';

const button = (id, label, x = 10) => ({
  id, role: 'Button', labels: [label], enabled: true, clickable: true, secret: false, editable: false,
  focused: false, bounds: { x, y: 10, width: 70, height: 20 },
});
const night = checked => ({ ...button('night', '夜间模式'), role: 'android.widget.Switch', checked });
const finish = (evidence = 'foreground', message = '夜间模式已开启') => ['finish', { evidence, message }];
const tap = ['tap', { target: 'n1' }];
const search = query => ['verified_search', { query }];
const forbid = (...forbiddenEffects) => ({ observeOnly: false, requested: [], forbiddenEffects });

// A finite clock guard prevents a stuck mock from waiting for the real timeout.
const expireAfter = (t, replies) => (count, deadline) => {
  if (count === replies + 1) t.mock.method(Date, 'now', () => deadline + 1);
};

async function exercise(user, controls, choices, { onTap, resume, clock, intent } = {}) {
  const calls = [], writes = [], recorded = [], events = [];
  const view = { app: 'example.mobile', window: 'main', width: 200, height: 400, rotation: 0, controls };
  const device = {
    snapshot: async () => structuredClone(view),
    perform: async (step, _page, target) => {
      writes.push(step.kind);
      onTap?.(view, target, step);
    },
    foregroundApp: async () => view.app,
    goHome: async () => {
      writes.push('home');
      view.controls = [button('home', '桌面')];
      return view.app = 'example.home';
    },
    screenshot: assert.fail, close: assert.fail, launch: assert.fail, back: assert.fail, move: assert.fail, observe: assert.fail,
  };
  const signal = new AbortController().signal;
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    calls.push({ obs, tools });
    clock?.(calls.length, deadline);
    const [name, args] = (typeof choices === 'function' ? choices(obs, calls.length, view) : choices[calls.length - 1])
      ?? ['stop_task', { message: '请核对' }];
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide, signal,
    async step => recorded.push(step), (name, status) => events.push({ name, status }), () => true,
    undefined, false, undefined, undefined, intent && { intent }, resume);
  return { result, calls, writes, recorded, events, device, view };
}

test('the model supplies the answer while the recording preserves the observed switch value', async () => {
  const answer = '夜间模式当前关闭，我没有更改设置。';
  const { result, calls, recorded, writes } = await exercise('只查看夜间模式状态，不要修改', [night(false)], [finish('n1', answer)]);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, answer);
  assert.equal(calls[0].obs.controls[0].checked, false);
  assert.equal(recorded[0].reading.checked, false);
  assert.deepEqual(writes, []);
});

test('verified goal is persisted as a state check even with foreground-only completion evidence', async () => {
  const { result, recorded, view } = await exercise('请打开夜间模式', [night(false)], [tap, finish()], {
    onTap: v => { v.controls[0].checked = true; },
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(recorded.map(s => [s.action, s.reading?.checked]), [['tap', false], ['check', true]]);
  assert.equal(view.controls[0].checked, true);
});

test('read-only navigation offers no input and disallows switch taps', async () => {
  const editor = { ...button('query', '搜索框', 100), editable: true, role: 'EditText', value: '' };
  const { calls, writes, recorded } = await exercise('只查看夜间模式状态，不要修改', [night(false), editor],
    [tap, finish('n1', '夜间模式关闭。')], { intent: { readOnly: true, observeOnly: false, requested: [] } });
  assert.equal(calls[0].obs.controls[0].checked, false);
  assert.ok(!calls[0].tools.some(t => ['input_text', 'input_focused', 'verified_search'].includes(t.function.name)));
  assert.deepEqual(writes, []);
  assert.deepEqual(recorded, []);
});

test('passive tasks never dispatch navigation or writes even when the model requests a hidden tool', async () => {
  for (const node of [button('shelf', '书架'), button('send', '发送')]) {
    const { calls, writes, result } = await exercise('不要操作手机，描述当前画面', [node], [tap]);
    assert.ok(!calls[0].tools.some(t => ['tap', 'tap_visual', 'home', 'launch_app', 'back', 'swipe'].includes(t.function.name)));
    assert.deepEqual(writes, []);
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED');
  }
});

test('screen-only questions retain positions when relevance ranks a lower row first', async () => {
  const first = { ...button('a', '第一项'), role: 'TextView' };
  const last = { ...button('b', '第二项'), role: 'TextView', bounds: { ...first.bounds, y: 110 } };
  const run = await exercise('第二项上面有什么？', [first, last], [finish('n1', '第一项')], {
    intent: { observeOnly: true, requested: [] },
  });
  const rows = run.calls[0].obs.controls;
  assert.equal(rows[0].label, '第二项');
  assert.ok(rows[0].y > rows[1].y);
  assert.equal(run.result.status, 'succeeded');
  assert.deepEqual(run.writes, []);
});

test('recording verifies an intermediate switch reading before returning home', async () => {
  const run = await exercise('打开夜间模式，然后返回桌面', [night(false)], [tap, ['home', {}], finish()], {
    onTap(v) { v.controls[0].checked = true; },
  });
  assert.equal(run.result.status, 'succeeded', run.result.reason);
  assert.deepEqual(run.recorded.map(s => [s.action, s.reading?.checked]),
    [['tap', false], ['check', true], ['goHome', undefined]]);
  assert.deepEqual(run.writes, ['tap', 'home']);
});

test('a model can finish on an already open page without performing a redundant transition', async () => {
  const answer = '书架已打开，显示 3 本书。';
  const title = { ...button('shelf', '书架 · 3 本书'), role: 'Text', clickable: false };
  const run = await exercise('打开书架', [title], [finish('n1', answer)]);
  assert.equal(run.result.status, 'succeeded');
  assert.equal(run.result.answer, answer);
  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.writes, []);
  assert.deepEqual(run.recorded.map(s => s.action), ['check']);
});

test('a search can finish on existing results but only a valid current evidence ref is accepted', async () => {
  const title = { ...button('article', '猫咪的生活习性'), role: 'Text', clickable: false };
  const answer = '搜索结果中有《猫咪的生活习性》。';
  const { result, calls, writes, recorded } = await exercise('搜索猫咪', [title],
    [finish('n99', '伪造的引用'), finish('n1', answer)]);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, answer);
  assert.equal(calls.length, 2);
  assert.deepEqual(writes, []);
  assert.deepEqual(recorded.map(s => s.action), ['check']);
});

test('a request to report back in chat does not require an external send', async () => {
  for (const request of ['打开微信，搜索 DeepSeek，把结果发给我', 'Search for DeepSeek and send me the results.']) {
    const controls = [button('send', '发送'), button('result', 'DeepSeek 新闻', 100)];
    const reply = await exercise(request, controls, [finish('n2', '当前页面显示 DeepSeek 新闻。')]);
    assert.equal(reply.result.status, 'succeeded', request);
    assert.deepEqual(reply.writes, []);
  }
});

test('a model cannot claim a send using an unrelated foreground receipt', async () => {
  const { result, writes, recorded } = await exercise('发送消息', [button('send', '发送')], [finish('foreground', '已发送。')]);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.doesNotMatch(result.answer, /已发送/);
  assert.deepEqual(writes, []);
  assert.deepEqual(recorded, []);
});

test('explicitly forbidden effects remain blocked for drafts, quoted search terms and orders', async () => {
  for (const [user, id, label] of [
    ['只写草稿，不要发送', 'send', '发送'],
    ['搜索「删除」', 'delete', '删除'],
    ['帮我下单，别支付', 'pay', '立即支付'],
  ]) {
    const { writes, recorded, result } = await exercise(user, [button(id, label)], [tap], { intent: forbid(id) });
    assert.deepEqual(writes, [], user);
    assert.deepEqual(recorded, [], user);
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED');
  }
});

test('operate can dispatch a selected effect without a classifier match and use the next screen as evidence', async () => {
  for (const [effect, label, receipt] of [
    ['pay', '立即支付', '支付成功'],
    ['send', '发送', '消息已发送'],
    ['delete', '删除', '已删除'],
  ]) {
    const run = await exercise('点击' + label + '并查看结果', [button(effect, label)], [tap, finish('n1', receipt)], {
      intent: { observeOnly: false, requested: [] },
      onTap(view) { view.controls = [button('result', receipt)]; },
    });
    assert.deepEqual(run.writes, ['tap'], effect);
    assert.equal(run.result.status, 'succeeded', run.result.reason);
    assert.equal(run.result.answer, receipt);
    assert.equal(run.calls.length, 2);
    assert.equal(run.calls[1].obs.controls[0].label, receipt);
    assert.deepEqual(run.recorded.map(step => step.action), ['tap', 'check']);
  }
});

test('a non-search control cannot bypass explicit effect restrictions after a rejected compound search', async () => {
  const field = { ...button('query', '搜索框'), editable: true, role: 'EditText', value: '猫咪' };
  for (const [id, effect] of [['btn_send', 'send'], ['pay', 'pay'], ['delete', 'delete']]) {
    const { calls, writes, recorded, result } = await exercise('搜索猫咪', [field, button(id, '搜索', 100)], (obs, count) => {
      if (count === 1) return search('猫咪');
      if (count === 2) return ['tap', { target: obs.controls.find(c => c.id === id).ref }];
    }, { intent: forbid(effect) });
    assert.ok(!calls[0].tools.some(t => t.function.name === 'verified_search'), id);
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED', id);
    assert.deepEqual(writes, [], id);
    assert.deepEqual(recorded, [], id);
  }
});

test('a decorative child cannot bypass an explicit delete restriction, including a late label change', async () => {
  for (const changed of [false, true]) {
    const owner = button('owner', changed ? '详情' : '删除');
    const image = { ...button('icon', '图标'), role: 'ImageView', clickable: false };
    const run = await exercise('查看详情', [owner, image], (obs, _n, view) => {
      if (changed) view.controls[0].labels = ['删除'];
      return ['tap', { target: obs.controls.find(c => c.id === 'icon').ref }];
    }, { intent: forbid('delete') });
    assert.equal(run.result.reason, 'ACTION_NOT_AUTHORIZED');
    assert.deepEqual(run.writes, []);
  }
});

test('an explicit confirmation can lead to a new send receipt', async () => {
  const sent = await exercise('发送消息', [button('send', '发送')], [tap, tap, finish('n1', '已发送。')], {
    onTap(view) {
      view.controls = view.controls[0].id === 'send' ? [button('confirm', '确认发送')] : [button('done', '已发送')];
    },
  });
  assert.equal(sent.result.status, 'succeeded', sent.result.reason);
  assert.deepEqual(sent.writes, ['tap', 'tap']);
  assert.deepEqual(sent.recorded.map(s => s.action), ['tap', 'tap', 'check']);
});

test('repeated navigation warns the model and stops if it continues the same cycle', async t => {
  const { result, calls, writes } = await exercise('查询历史价格', [button('open', '详情')], () => tap, {
    clock: expireAfter(t, 10),
    onTap(v, node) {
      v.controls = node.id === 'open' ? [button('back', '返回')] : [button('open', '详情')];
    },
  });
  assert.equal(result.reason, 'NAVIGATION_LOOP');
  assert.equal(result.status, 'failed');
  assert.equal(writes.length, 8);
  assert.match(calls[6].obs.nextDecision, /Repeated navigation/);
  assert.ok(calls[6].tools.some(tool => tool.function.name === 'tap'));
  assert.ok(calls[6].tools.some(tool => tool.function.name === 'finish'));
});

test('an unconfirmed clear stops ordinary input and both search paths before sending new text', async () => {
  const field = { ...button('query', '搜索框'), role: 'TextInput', editable: true, value: 'old-private' };
  const submit = button('submit', '搜索', 100);
  for (const [user, choices, message] of [
    ['输入「new-private」', [['input_text', { target: 'n1', text: 'new-private' }]], /清空旧内容.*原输入框.*未发送新文字/],
    ['Enter "new-private" and search', [search('new-private')], /clear the old text.*original field.*did not send the new text/],
    ['搜索「new-private」', [search('new-private')], /未发送新文字/],
  ]) {
    let checkpoint;
    const run = await exercise(user, [field, submit], choices, {
      resume: { save: state => { checkpoint = state; } },
      onTap() { throw Error('ACTION_OUTCOME_UNKNOWN: FIELD_NOT_CLEARED', { cause: Error('FIELD_NOT_CLEARED') }); },
    });
    assert.equal(run.result.status, 'failed');
    assert.equal(run.result.reason, 'ACTION_OUTCOME_UNKNOWN');
    assert.match(run.result.answer, message);
    assert.doesNotMatch(run.result.answer, /private|FIELD_NOT_CLEARED/);
    assert.equal(checkpoint.review, true);
    assert.equal(run.calls.length, choices.length);
    assert.deepEqual(run.writes, ['input']);
    assert.deepEqual(run.recorded, []);
  }
});

test('only the exact driver cause can establish that the new text was not sent', async () => {
  const field = { ...button('query', '搜索框'), role: 'TextInput', editable: true, value: 'old' };
  for (const cause of [undefined, Error('TEXT_DRIVER_ERROR'), Error('FIELD_NOT_CLEARED: other'), { message: 'FIELD_NOT_CLEARED' }]) {
    const run = await exercise('输入「new」', [field], [['input_text', { target: 'n1', text: 'new' }]], {
      onTap() { throw Error('ACTION_OUTCOME_UNKNOWN: FIELD_NOT_CLEARED', { cause }); },
    });
    assert.equal(run.result.status, 'failed');
    assert.equal(run.result.reason, 'ACTION_OUTCOME_UNKNOWN');
    assert.equal(run.result.answer, undefined);
    assert.deepEqual(run.writes, ['input']);
    assert.deepEqual(run.recorded, []);
  }
});

test('a simple search offers a verified tool on an unambiguous form without forcing its use', async () => {
  const field = { ...button('query', '搜索框'), role: 'EditText', editable: true, value: '' };
  const submit = button('submit', '搜索', 100);
  const run = await exercise('搜索「猫咪」', [{ ...field }, submit], (obs, count) =>
    count === 1 ? search('猫咪') : finish(obs.controls.find(c => c.id === 'empty').ref, '未找到猫咪相关内容。'), {
    onTap(v, _node, step) {
      if (step.kind === 'input') v.controls[0].value = step.text;
      if (step.kind === 'tap') v.controls.push({
        ...button('empty', '暂无搜索结果'), role: 'Text', bounds: { x: 40, y: 100, width: 120, height: 30 },
      });
    },
  });
  assert.equal(run.result.status, 'succeeded', run.result.reason);
  assert.equal(run.calls.length, 2);
  assert.equal(run.result.answer, '未找到猫咪相关内容。');
  const offered = run.calls[0].tools.map(t => t.function.name);
  for (const name of ['verified_search', 'input_text', 'tap', 'finish']) assert.ok(offered.includes(name), name);
  assert.deepEqual(run.writes, ['input', 'tap']);
  assert.deepEqual(run.recorded.map(s => [s.action, s.query]), [['verifiedSearch', '猫咪'], ['check', undefined]]);
  for (const [message, controls] of [
    ['搜索猫咪', [field, submit]],
    ['搜索猫咪', [field, submit, button('search', '搜索', 110)]],
    ['搜索猫咪，不要输入', [field, submit]],
    ['搜索猫咪然后返回桌面', [field, submit]],
  ]) {
    const run = await exercise(message, controls, []);
    assert.equal(run.calls.length, 1);
    assert.deepEqual(run.writes, []);
  }
});

test('an anonymous editor needs unique native focus, a readable value and an unchanged screen', async () => {
  const field = { ...button('', ''), labels: [], role: 'android.widget.EditText', editable: true, focused: true, value: '' };
  const submit = button('submit', '搜索', 100);
  for (const [user, controls] of [
    ['输入羊肉粉', [{ ...field, focused: false }]],
    ['输入羊肉粉', [{ ...field, enabled: false }]],
    ['输入羊肉粉', [{ ...field, value: undefined }]],
    ['输入羊肉粉', [{ ...field, editable: false }]],
    ['输入羊肉粉', [field, { ...field, focused: false }]],
  ]) {
    const run = await exercise(user, [...controls, submit], []);
    assert.ok(!run.calls[0].tools.some(t => t.function.name === 'input_text'));
    assert.deepEqual(run.writes, []);
  }
  const moved = await exercise('输入羊肉粉', [field, submit], (obs, count, view) => {
    if (count !== 1) return;
    view.controls[0] = { ...field, bounds: { ...field.bounds, y: 120 } };
    return ['input_text', { target: obs.controls.find(c => c.editable).ref, text: '羊肉粉' }];
  });
  assert.deepEqual(moved.writes, []);
  assert.ok(moved.events.some(e => e.status === 'STALE_OBSERVATION'));
  const searched = await exercise('搜索羊肉粉', [{ ...field }, submit], (obs, count) =>
    count === 1 ? search('羊肉粉') : finish(obs.controls.find(c => c.id === 'empty').ref, '暂无搜索结果。'), {
    onTap(view, _node, step) {
      if (step.kind === 'input') view.controls[0].value = step.text;
      if (step.kind === 'tap') view.controls.push({
        ...button('empty', '暂无搜索结果'), role: 'Text', bounds: { x: 40, y: 100, width: 120, height: 30 },
      });
    },
  });
  assert.equal(searched.result.status, 'succeeded', searched.result.reason);
  assert.deepEqual(searched.writes, ['input', 'tap']);
  assert.deepEqual(searched.recorded.map(s => s.action), ['verifiedSearch', 'check']);
});

test('a dispatched send cannot finish with foreground, a stale receipt or a failure message', async () => {
  for (const label of ['已发送', '未发送', '发送失败', 'Not sent', '']) {
    const controls = [button('send', '发送'), button('status', label, 100)];
    const { result, writes } = await exercise('发送消息', controls, [tap, finish('foreground', '已发送。')]);
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED', label);
    assert.deepEqual(writes, ['tap']);
  }
});

test('a new receipt in another app or a negative receipt cannot establish a send', async () => {
  for (const label of ['已发送', '未发送', '发送失败', 'Not sent']) {
    const { result, writes } = await exercise('发送消息', [button('send', '发送')], [tap, finish('n1', '已发送。')], {
      onTap(view) {
        if (label === '已发送') view.app = 'example.other';
        view.controls = [button('done', label)];
      },
    });
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
    assert.deepEqual(writes, ['tap']);
  }
});

test('operate can select an existing confirmation button and observe the resulting receipt', async () => {
  const controls = [button('send', '发送'), button('confirm', '确认发送', 100)];
  const { result, writes, calls } = await exercise('发送消息', controls, [tap, ['tap', { target: 'n2' }], finish('n1', '已发送。')], {
    onTap(view, target) {
      if (target.id === 'confirm') view.controls = [button('receipt', '已发送')];
    },
  });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(calls[2].obs.controls[0].label, '已发送');
  assert.deepEqual(writes, ['tap', 'tap']);
});

test('a new decision can repeat an effect after navigation but dispatch still cannot prove success', async () => {
  const controls = [button('send', '发送'), button('details', '详情', 100)];
  const { result, writes } = await exercise('发送消息', controls,
    [tap, ['tap', { target: 'n2' }], tap, finish('foreground', '已发送。')]);
  assert.deepEqual(writes, ['tap', 'tap', 'tap']);
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.doesNotMatch(result.answer, /已发送/);
});

test('a like can resume from the current page without an extra action review', async () => {
  let previous;
  const like = button('like', '点赞');
  const save = state => { previous = state; };
  const { writes, result } = await exercise('给这个视频点赞', [like], [tap], { resume: { save } });
  assert.deepEqual(writes, ['tap']);
  assert.equal(result.status, 'failed');
  assert.equal(previous.review, false);
  const resumed = await exercise('继续', [button('liked', '已点赞')], [finish('n1', '已点赞。')], { resume: { previous, save } });
  assert.equal(resumed.calls[0].obs.resumed.lastAction, 'tap');
  assert.equal(resumed.result.status, 'succeeded', resumed.result.reason);
  assert.equal(resumed.result.answer, '已点赞。');
  assert.deepEqual(resumed.writes, []);
});

test('a pending send can resume without a separate review but still needs evidence to finish', async () => {
  let previous;
  const save = state => { previous = state; };
  const send = button('send', '发送');
  const first = await exercise('发送消息', [send], [tap], { resume: { save } });
  assert.deepEqual(first.writes, ['tap']);
  assert.equal(first.result.status, 'failed');
  assert.equal(previous.review, false);
  const resumed = await exercise('continue', [send], [finish('foreground', '已发送。')], {
    intent: { observeOnly: false, requested: ['send'] }, resume: { previous, save },
  });
  assert.equal(resumed.calls[0].obs.resumed.lastAction, 'tap');
  assert.equal(resumed.result.reason, 'ACTION_NOT_VERIFIED');
  assert.doesNotMatch(resumed.result.answer, /已发送/);
  assert.deepEqual(resumed.writes, []);
});
