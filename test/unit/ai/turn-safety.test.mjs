import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

const button = (id, label, x = 10) => ({
  id, role: 'Button', labels: [label], enabled: true, clickable: true, secret: false, editable: false,
  focused: false, bounds: { x, y: 10, width: 70, height: 20 },
});
const night = checked => ({ ...button('night', '夜间模式'), role: 'android.widget.Switch', checked });
const finish = (evidence = 'foreground', message = '夜间模式已开启') => ['finish', { evidence, message }];
const tap = ['tap', { target: 'n1' }];
const search = query => ['verified_search', { query }];

// A finite clock guard prevents a stuck mock from waiting for the real timeout.
const expireAfter = (t, replies) => (count, deadline) => {
  if (count === replies + 1) t.mock.method(Date, 'now', () => deadline + 1);
};

async function exercise(user, controls, choices, { onTap, resume, clock } = {}) {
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
      ?? ['ask_user', { message: '请核对' }];
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide, signal,
    async step => recorded.push(step), (name, status) => events.push({ name, status }), () => true,
    undefined, false, undefined, undefined, undefined, resume);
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

test('read-only forbids editing and toggling even if the model requests a tap', async () => {
  const editor = { ...button('query', '搜索框', 100), editable: true, role: 'EditText', value: '' };
  const { calls, writes, recorded } = await exercise('只查看夜间模式状态，不要修改', [night(false), editor],
    [tap, finish('n1', '夜间模式关闭。')]);
  assert.equal(calls[0].obs.controls[0].checked, false);
  assert.ok(!calls[0].tools.some(t => ['input_text', 'input_focused', 'verified_search'].includes(t.function.name)));
  assert.deepEqual(writes, []);
  assert.ok(recorded.every(s => s.action === 'check'));
});

test('observation-only never permits navigation, even through an ordinary button', async () => {
  const { calls, writes } = await exercise('不要操作手机，描述当前画面', [button('shelf', '书架')],
    [tap, finish('n1', '有一个书架按钮。')]);
  assert.ok(!calls[0].tools.some(t => ['tap', 'tap_visual', 'swipe', 'home', 'back', 'launch_app'].includes(t.function.name)));
  assert.deepEqual(writes, []);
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

test('a request to report back in chat never forces or authorizes an external send', async () => {
  for (const request of ['打开微信，搜索 DeepSeek，把结果发给我', 'Search for DeepSeek and send me the results.']) {
    const controls = [button('send', '发送'), button('result', 'DeepSeek 新闻', 100)];
    const reply = await exercise(request, controls, [finish('n2', '当前页面显示 DeepSeek 新闻。')]);
    assert.equal(reply.result.status, 'succeeded', request);
    assert.deepEqual(reply.writes, []);
    const attempt = await exercise(request, controls, obs =>
      ['tap', { target: obs.controls.find(c => c.id === 'send').ref }]);
    assert.equal(attempt.result.reason, 'ACTION_NOT_AUTHORIZED', request);
    assert.deepEqual(attempt.writes, []);
  }
});

test('a model cannot claim a send using an unrelated foreground receipt', async () => {
  const { result, writes, recorded } = await exercise('发送消息', [button('send', '发送')], [finish('foreground', '已发送。')]);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.doesNotMatch(result.answer, /已发送/);
  assert.deepEqual(writes, []);
  assert.deepEqual(recorded, []);
});

test('neither a draft nor a search term authorizes an external action', async () => {
  for (const [user, id, label] of [
    ['只写草稿，不要发送', 'send', '发送'],
    ['搜索「删除」', 'delete', '删除'],
    ['帮我下单，别支付', 'pay', '立即支付'],
  ]) {
    const { result, writes, recorded } = await exercise(user, [button(id, label)], [tap]);
    assert.equal(result.status, 'needs_review', user);
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED', user);
    assert.deepEqual(writes, [], user);
    assert.deepEqual(recorded, [], user);
  }
});

test('a consequential control disguised as Search cannot be submitted through the compound tool or a tap', async () => {
  const field = { ...button('query', '搜索框'), editable: true, role: 'EditText', value: '猫咪' };
  for (const id of ['btn_send', 'pay', 'delete']) {
    const { calls, writes, recorded, result } = await exercise('搜索猫咪', [field, button(id, '搜索', 100)], (obs, count) => {
      if (count === 1) return search('猫咪');
      if (count === 2) return ['tap', { target: obs.controls.find(c => c.id === id).ref }];
    });
    assert.ok(!calls[0].tools.some(t => t.function.name === 'verified_search'), id);
    assert.equal(result.status, 'needs_review', id);
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED', id);
    assert.deepEqual(writes, [], id);
    assert.deepEqual(recorded, [], id);
  }
});

test('send actions are recorded and the turn continues without a review gate', async () => {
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
  assert.equal(result.status, 'needs_review');
  assert.equal(writes.length, 8);
  assert.match(calls[6].obs.nextDecision, /Repeated navigation/);
  assert.ok(calls[6].tools.some(tool => tool.function.name === 'tap'));
  assert.ok(calls[6].tools.some(tool => tool.function.name === 'finish'));
});

test('an unconfirmed clear stops ordinary input and both search paths before sending new text', async () => {
  const field = { ...button('query', '搜索框'), role: 'TextInput', editable: true, value: 'old-private' };
  const submit = button('submit', '搜索', 100);
  for (const [user, choices, message] of [
    ['输入「new-private」', [['input_text', { target: 'n1', text: 'new-private' }]], /清空旧内容.*原输入框.*未发送新文字.*手机上核对/],
    ['Enter "new-private" and search', [search('new-private')], /clear the old text.*original field.*did not send the new text.*on your phone/],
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

test('a continuation can follow a send without automatically resending', async () => {
  let previous;
  const save = state => { previous = state; };
  const send = button('send', '发送');
  await exercise('发送消息', [send], [tap], { resume: { save } });
  assert.equal(previous.review, false);
  const resumed = await exercise('continue', [send], [], { resume: { previous, save } });
  assert.deepEqual(resumed.writes, []);
});
