import assert from 'node:assert/strict';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { conversationSkills } from '../../../dist/service/runs/workflows.js';

const button = (id, label, x = 10) => ({
  id, role: 'Button', labels: [label], enabled: true, clickable: true, secret: false, editable: false,
  focused: false, bounds: { x, y: 10, width: 70, height: 20 },
});
const night = checked => ({ ...button('night', '夜间模式'), role: 'android.widget.Switch', checked });
const finish = (evidence = 'foreground') => ['finish', { evidence, message: '夜间模式已开启' }];
const tap = ['tap', { target: 'n1' }];

// Complete the specified number of model replies, then cross the deadline
// during the next one. An unverified finish must never become a receipt.
const expireAfter = (t, replies) => (count, deadline) => {
  if (count === replies + 1) t.mock.method(Date, 'now', () => deadline + 1);
};

async function exercise(user, controls, choices, { onTap, workflow, resume, clock } = {}) {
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
  const skills = workflow && conversationSkills({
    run: { device, signal, platform: 'android', row: { principal: '{}', id: 'test', deviceId: 'phone' } },
    resources: { chatSkills: () => ({
      discover: async () => [{ id: 'demo.route', title: 'Route', version: 1, platforms: ['android'] }],
      resolve: async () => ({ steps: workflow }),
    }) },
    results: { roundSteps() {} }, check() {}, progress() {},
    recording: { remaining: () => 100, confirm: steps => recorded.push(...steps) },
  });
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    calls.push({ obs, tools });
    clock?.(calls.length, deadline);
    const [name, args] = (typeof choices === 'function' ? choices(obs, calls.length, view) : choices[calls.length - 1])
      ?? ['ask_user', { message: '请核对' }];
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide, signal,
    async step => recorded.push(step), (name, status) => events.push({ name, status }), () => true,
    undefined, false, undefined, undefined, skills, resume);
  return { result, calls, writes, recorded, events, device, view };
}

test('a switch reference proves its reading, never the opposite value asserted by the model', async t => {
  for (const evidence of ['n1', 'foreground']) {
    const { result, recorded, writes, calls } = await exercise('请打开夜间模式', [night(false)], () => finish(evidence),
      { clock: expireAfter(t, 2) });
    assert.equal(result.status, 'needs_review');
    assert.equal(result.reason, 'TIME_BUDGET');
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => call.obs.controls[0].checked === false));
    assert.deepEqual(recorded, []);
    assert.deepEqual(writes, []);
  }
  const read = await exercise('只查看夜间模式状态，不要修改', [night(false)], [finish('n1')]);
  assert.equal(read.result.status, 'succeeded');
  assert.match(read.result.answer, /关闭/);
  assert.equal(read.recorded[0].reading.checked, false);
});

test('verified goal is persisted as a state check even with foreground-only completion evidence', async () => {
  const { result, recorded, device, view } = await exercise('请打开夜间模式', [night(false)], [tap, finish()], {
    onTap: v => { v.controls[0].checked = true; },
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(recorded.map(s => [s.action, s.reading?.checked]), [['tap', false], ['check', true]]);
  const script = await compileScript({ platform: 'android', steps: recorded }, 'android');
  view.controls[0].checked = false;
  const round = await executeRound(device, 'android:test', { script }, new AbortController().signal);
  assert.equal(round.status, 'succeeded');
  assert.equal(view.controls[0].checked, true);
});

test('read-only and already satisfied switches stay readable but cannot be toggled', async () => {
  for (const [user, checked] of [['只查看夜间模式状态，不要修改', false], ['打开夜间模式', true]]) {
    const { calls, writes } = await exercise(user, [night(checked)], [tap, finish()]);
    assert.ok(!calls[0].tools.some(t => t.function.name === 'tap'));
    assert.equal(calls[0].obs.controls[0].checked, checked);
    assert.deepEqual(writes, []);
  }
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

test('an unknown page cannot be inferred from a stationary foreground or an unchanged button', async t => {
  for (const actions of [[finish()], [tap, finish('n1')]]) {
    const run = await exercise('打开书架', [button('shelf', '书架')], actions,
      { clock: expireAfter(t, actions.length) });
    assert.equal(run.result.status, 'needs_review');
    assert.equal(run.result.reason, 'TIME_BUDGET');
    assert.equal(run.calls.length, actions.length + 1);
    assert.deepEqual(run.writes, actions.length === 1 ? [] : ['tap']);
  }
});

test('skipping a natural search cannot be certified by citing the search button', async t => {
  const { result, calls, writes, recorded } = await exercise('搜索猫咪', [button('search', '搜索')], () => finish('n1'),
    { clock: expireAfter(t, 2) });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(calls.length, 3);
  assert.deepEqual(writes, []);
  assert.deepEqual(recorded, []);
});

test('an unrequested send is hidden and an authorized send requires review without auto-recording it', async () => {
  const send = button('send', '发送');
  const read = await exercise('只看这条消息，不要发送', [send], [tap]);
  assert.deepEqual(read.writes, []);
  const skipped = await exercise('发送消息', [send], [finish('n1')]);
  assert.equal(skipped.result.status, 'needs_review');
  const sent = await exercise('发送消息', [send], [tap, tap]);
  assert.equal(sent.result.reason, 'ACTION_REVIEW_REQUIRED');
  assert.deepEqual(sent.writes, ['tap']);
  assert.deepEqual(sent.recorded, []);
});

const skill = ['run_skill', { skillId: 'demo.route', skillVersion: 1 }];
test('revisiting the same list and detail asks for another route instead of ending at the cycle limit', async t => {
  const { result, calls, writes } = await exercise('查询历史价格', [button('open', '详情')], () => tap, {
    clock: expireAfter(t, 6),
    onTap(v, node) {
      v.controls = node.id === 'open' ? [button('back', '返回')] : [button('open', '详情')];
    },
  });
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(result.status, 'needs_review');
  assert.equal(calls.length, 7);
  assert.equal(writes.length, 6);
  assert.match(calls[4].obs.nextDecision, /Repeated navigation/);
  assert.ok(calls[6].tools.some(tool => tool.function.name === 'tap'));
  assert.ok(!calls[6].tools.some(tool => tool.function.name === 'report_partial'));
});

test('an unconfirmed clear stops ordinary input and both search paths before sending new text', async () => {
  const field = { ...button('query', '搜索框'), role: 'TextInput', editable: true, value: 'old-private' };
  const submit = button('submit', '搜索', 100);
  for (const [user, choices, message] of [
    ['输入「new-private」', [['input_text', { target: 'n1', text: 'new-private' }]], /清空旧内容.*原输入框.*未发送新文字.*手机上核对/],
    ['Enter "new-private" and search', [['verified_search', { next: 'report' }]], /clear the old text.*original field.*did not send the new text.*on your phone/],
    ['搜索「new-private」', [], /未发送新文字/],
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

test('a simple search takes the local verified path only on an unambiguous form', async () => {
  const field = { ...button('query', '搜索框'), role: 'EditText', editable: true, value: '' };
  const submit = button('submit', '搜索', 100);
  const run = await exercise('搜索「猫咪」', [{ ...field }, submit], [], {
    onTap(v, _node, step) {
      if (step.kind === 'input') v.controls[0].value = step.text;
      if (step.kind === 'tap') v.controls.push({
        ...button('empty', '暂无搜索结果'), role: 'Text', bounds: { x: 40, y: 100, width: 120, height: 30 },
      });
    },
  });
  assert.equal(run.result.status, 'succeeded', run.result.reason);
  assert.equal(run.calls.length, 0);
  assert.deepEqual(run.writes, ['input', 'tap']);
  assert.deepEqual(run.recorded.map(s => [s.action, s.query]), [['verifiedSearch', '猫咪']]);
  for (const [message, controls] of [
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
    ['只读，不要输入', [field]],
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
  const search = await exercise('搜索羊肉粉', [{ ...field }, submit], [], {
    onTap(view, _node, step) {
      if (step.kind === 'input') view.controls[0].value = step.text;
      if (step.kind === 'tap') view.controls.push({
        ...button('empty', '暂无搜索结果'), role: 'Text', bounds: { x: 40, y: 100, width: 120, height: 30 },
      });
    },
  });
  assert.equal(search.result.status, 'succeeded', search.result.reason);
  assert.deepEqual(search.writes, ['input', 'tap']);
  assert.deepEqual(search.recorded.map(s => s.action), ['verifiedSearch']);
});

test('a continuation cannot reissue an external action or rerun a previously attempted skill', async () => {
  let previous;
  const save = state => { previous = state; };
  const send = button('send', '发送');
  await exercise('发送消息', [send], [tap], { resume: { save } });
  assert.equal(previous.review, true);
  const blocked = await exercise('继续', [send], [tap], { resume: { save, previous } });
  assert.equal(blocked.result.reason, 'RESUME_REVIEW_REQUIRED');
  assert.deepEqual(blocked.calls, []);
  assert.deepEqual(blocked.writes, []);
  const controls = [button('shelf', '书架')];
  const workflow = [{ action: 'tap', id: 'shelf' }];
  await exercise('查看书架', controls, [skill], { workflow, resume: { save } });
  assert.deepEqual(previous.attempted, ['demo.route']);
  const resumed = await exercise('continue', controls, [skill], { workflow, resume: { previous, save } });
  assert.ok(!resumed.calls[0].tools.some(t => t.function.name === 'run_skill'));
  assert.deepEqual(resumed.writes, []);
});
test('expanded workflows cannot bypass the intent with selector or coordinate taps', async () => {
  for (const target of [{ id: 'send' }, { x: 0.2, y: 0.05 }]) {
    const { result, writes, recorded } = await exercise('查看草稿，不要发送', [button('send', '发送')], [skill], {
      workflow: [{ action: 'tap', ...target }],
    });
    assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED');
    assert.deepEqual(writes, []);
    assert.deepEqual(recorded, []);
  }
});

test('a skill receipt cannot prove navigation when the last tap had no effect', async () => {
  const { result, writes } = await exercise('打开书架', [button('shelf', '书架')], [skill, finish('lastSkill')], {
    workflow: [{ action: 'tap', id: 'shelf' }],
  });
  assert.equal(result.reason, 'SKILL_EFFECT_UNVERIFIED');
  assert.deepEqual(writes, ['tap']);
});
