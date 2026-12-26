import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import { runConversation } from '../../helpers/intent.mjs';

const app = 'com.ss.android.ugc.aweme';
const task = '找到点赞超过一万的两个不同视频，整理它们的标题和作者';
const finish = ['finish', { evidence: 'foreground', message: '山间露营 @一、海边露营 @二' }];
const swipe = ['swipe', { direction: 'up', note: '已查看第一张卡片' }];

function node(id, text, y, role = 'Text') {
  return {
    id, labels: text ? [text] : [], role, enabled: true, editable: false, focused: false, secret: false,
    bounds: { x: 10, y, width: 110, height: 22 },
  };
}
function phone(withSearch = false) {
  const actions = [];
  const view = { app, window: 'main', width: 220, height: 420, rotation: 0, controls: [] };
  function results(index) {
    const title = ['山间露营', '海边露营'][index];
    const card = { label: title, ancestor: 'card', bounds: { x: 0, y: 70, width: 200, height: 200 } };
    const list = node('results', '', 60, 'List');
    list.bounds.height = 330;
    view.controls = [node('query', '露营', 10), list,
      { ...node('caption', title, 80), card },
      { ...node('author', ['@一', '@二'][index], 120), card },
      { ...node('like_count', ['1.3万', '10200'][index], 160), card }];
  }
  if (withSearch) {
    const field = { ...node('search_box', '搜索框', 10, 'TextInput'), editable: true, value: '' };
    const submit = node('submit', '搜索', 10, 'Button');
    submit.bounds = { ...submit.bounds, x: 145, width: 45 };
    view.controls = [field, submit];
  } else results(0);
  return {
    actions, view, results,
    snapshot: async () => structuredClone(view),
    foregroundApp: async () => view.app,
    async goHome() {
      actions.push('home');
      view.app = 'example.home';
      view.controls = [node('launcher', '桌面', 20)];
      return view.app;
    },
    async perform(step, _current, target) {
      actions.push(step.kind);
      if (step.kind === 'input') view.controls[0].value = step.text;
      else if (step.kind === 'tap' && target.id === 'submit') results(0);
      else if (step.kind === 'swipe') results(1);
      else assert.fail(step.kind);
    },
  };
}

async function run(device, user, actions, previous, repair = () => ({ decision: 'stop' })) {
  const prompts = [], records = [], outcomes = [];
  const repairs = [];
  let state;
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    if (tools[0].function.name === 'replan_goal') {
      repairs.push({ obs, tools: tools.map(t => t.function.name) });
      const args = { observationId: obs.observationId, ...repair(obs) };
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'repair',
        function: { name: 'replan_goal', arguments: JSON.stringify(args) } }] };
    }
    if (tools[0].function.name === 'verify_goal') {
      const args = { observationId: obs.observationId, delivery: 'included', state: 'complete', expected: 2,
        cited: obs.evidence.filter(entry => !entry.fields[0].value.startsWith('@')).map(e => e.id) };
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'audit',
        function: { name: 'verify_goal', arguments: JSON.stringify(args) } }] };
    }
    const refs = tools.find(t => t.function.name === 'save_finding')?.function.parameters.properties.target.enum;
    const ref = id => obs.controls.find(c => c.id === id).ref;
    const action = actions[prompts.length];
    prompts.push({ obs, refs });
    assert.ok(action, 'unexpected extra inference');
    const [name, args] = typeof action === 'function' ? action(ref, refs, deadline) : action;
    const { observationId } = obs;
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: observationId,
      function: { name, arguments: chatArguments(name, observationId, args) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide,
    AbortSignal.timeout(5000), async step => records.push(step), (_event, outcome) => outcomes.push(outcome), () => true,
    undefined, false, undefined, undefined, undefined, { previous, save: s => { state = structuredClone(s); } });
  return { result, prompts, records, outcomes, state, repairs };
}
const save = (ref, refs) => {
  assert.ok(refs.includes(ref('caption')));
  return ['save_finding', { target: ref('caption') }];
};
const expire = t => (_ref, _refs, deadline) => {
  t.mock.method(Date, 'now', () => deadline + 1);
  return finish;
};

test('saving independent labels in one call records each checked field with a separate ID', async () => {
  const device = phone(false);
  const { result, state, records } = await run(device, task, [
    ref => ['save_finding', { target: ref('caption'), also: [ref('author')] }],
    ['stop_task', { message: 'done' }],
  ]);
  assert.deepEqual(state.evidence.map(e => [e.id, e.fields[0].value]), [['f1', '山间露营'], ['f2', '@一']]);
  assert.deepEqual(state.trace.savedBy, { f1: 'save_finding', f2: 'save_finding' });
  assert.equal(state.trace.total, 0);
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(records.map(s => s.reading?.label), ['山间露营', '@一']);
  assert.deepEqual(device.actions, []);
});

test('a verified search exposes the first result for collection before any swipe and checks the final home screen', async () => {
  const device = phone(true);
  const { result, prompts, records } = await run(device, '打开抖音，搜索露营，' + task + '，然后返回桌面', [
    ref => ['input_text', { target: ref('search_box'), text: '露营' }],
    ref => ['tap', { target: ref('submit') }],
    save, ref => ['save_finding', { target: ref('author') }], swipe, save, ['home', {}], finish,
  ]);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.actions, ['input', 'tap', 'swipe', 'home']);
  assert.ok(prompts.every(p => p.obs.taskProgress === undefined));
  assert.deepEqual(prompts.at(-1).obs.savedNotes, ['山间露营', '@一', '已查看第一张卡片', '海边露营']);
  assert.equal(result.answer, finish[1].message);
  assert.deepEqual(records.filter(r => r.action === 'check').map(r => r.reading?.label),
    ['山间露营', '@一', '海边露营']);
});

test('a model reporting only the visible subset must return partial progress', async () => {
  const device = phone();
  const answer = '只能核实第一条，山间露营。';
  const { result, prompts, records } = await run(device, task, [save,
    ref => ['finish', { evidence: ref('caption'), completion: 'partial', message: answer }]]);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'GOAL_INCOMPLETE');
  assert.equal(result.evidence[0].fields[0].value, '山间露营');
  assert.equal(result.answer, answer);
  assert.deepEqual(prompts[1].obs.savedNotes, ['山间露营']);
  assert.deepEqual(device.actions, []);
  assert.ok(records.every(s => s.action === 'check'));
});

test('a false claim of full coverage fails even when the reviewer ignores its own required count', async () => {
  const { result } = await run(phone(), task, [save, finish]);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'GOAL_INCOMPLETE');
  assert.equal(result.completion.expected, 2);
  assert.deepEqual(result.completion.cited, ['f1']);
  assert.equal(result.modelCalls, 4);
  assert.notEqual(result.answer, finish[1].message);
});

const strategy = { decision: 'continue', objectives: 'Find the remaining record', strategy: 'Check the next page' };
const start = ['plan_goal', { objectives: 'Read two distinct records and compare them', strategy: 'Inspect visible rows', expected: 2 }];
const read = ref => ['save_item', { target: ref('caption'), details: [ref('author'), ref('like_count')] }];

test('the LLM revises an incomplete plan, takes a fresh action and verifies the original goal', async () => {
  const device = phone();
  const { result, prompts, repairs, outcomes, state } = await run(device, task,
    [start, read, finish, swipe, read, finish], undefined, () => strategy);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.actions, ['swipe']);
  assert.deepEqual(repairs[0].tools, ['replan_goal']);
  assert.equal(repairs[0].obs.request, task);
  assert.equal(repairs[0].obs.completion.state, 'partial');
  assert.equal(repairs[0].obs.evidence.length, 1);
  assert.equal(repairs[0].obs.trace.initialPlan.expected, 2);
  assert.deepEqual(repairs[0].obs.trace.counts, {});
  assert.deepEqual(state.trace.counts, { swipe: 1 });
  assert.deepEqual(result.evidence.map(e => e.afterAction), [0, 1]);
  assert.equal(prompts[1].obs.goalPlan.strategy, start[1].strategy);
  assert.equal(prompts[3].obs.goalPlan.strategy, strategy.strategy);
  assert.notEqual(prompts[3].obs.observationId, repairs[0].obs.observationId);
  assert.ok(outcomes.includes('replanned'));
  assert.equal(result.replans, 1);
  assert.equal(result.modelCalls, 9);
  assert.deepEqual(result.completion.cited, ['f1', 'f2']);
  assert.equal(result.items.length, 2);
  assert.equal(state.goalPlan.expected, 2);
});

test('no new evidence on the same page stops correction and retains verified work', async () => {
  const { result, repairs } = await run(phone(), task, [read, finish, finish], undefined, () => strategy);
  assert.equal(result.reason, 'GOAL_INCOMPLETE');
  assert.equal(result.partialItems.length, 1);
  assert.equal(repairs.length, 1);
  assert.equal(result.replans, 1);
});

test('a timed-out correction resumes with its objectives, evidence and budget intact', async t => {
  const device = phone();
  const paused = await run(device, task, [read, finish, expire(t)], undefined, () => strategy);
  assert.equal(paused.result.reason, 'TIME_BUDGET');
  assert.equal(paused.result.replans, 1);
  assert.equal(paused.state.goalPlan.replans, 1);
  t.mock.restoreAll();
  const resumed = await run(device, '继续', [swipe, read, finish], JSON.parse(JSON.stringify(paused.state)));
  assert.equal(resumed.prompts[0].obs.goalPlan.strategy, strategy.strategy);
  assert.equal(resumed.result.status, 'succeeded', resumed.result.reason);
  assert.equal(resumed.result.replans, 1);
  assert.deepEqual(resumed.result.completion.cited, ['f1', 'f2']);
  assert.deepEqual(device.actions, ['swipe']);
});

test('stopping retains partial results and a malformed plan cannot dispatch an action', async () => {
  const question = 'Which source should I use?';
  for (const decision of [{ decision: 'stop', strategy: question }, { ...strategy, action: 'swipe' }]) {
    const device = phone();
    const { result, repairs } = await run(device, task, [read, finish], undefined, () => decision);
    assert.equal(result.status, 'failed');
    assert.equal(result.partialItems.length, 1);
    assert.equal(repairs.length, 1);
    assert.equal(result.replyRequested, false);
    assert.notEqual(result.answer, question);
    assert.deepEqual(device.actions, []);
  }
});

test('restoring an exhausted plan or a prior state change cannot authorize another correction', async () => {
  for (const previous of [
    { request: task, goalPlan: { ...start[1], replans: 3 } },
    { request: task, wroteState: true },
  ]) {
    const device = phone();
    const { result, repairs } = await run(device, '继续', [read, finish], previous, () => strategy);
    assert.equal(result.reason, 'GOAL_INCOMPLETE');
    assert.equal(repairs.length, 0);
    assert.deepEqual(device.actions, []);
  }
});

test('resuming after timeout keeps selected evidence separate from model notes', async t => {
  const device = phone();
  const partial = await run(device, task, [save, swipe, expire(t)]);
  assert.equal(partial.result.status, 'failed');
  assert.equal(partial.result.reason, 'TIME_BUDGET');
  assert.equal(partial.state.goals, undefined);
  assert.equal(partial.state.items, undefined);
  assert.match(partial.result.answer, /山间露营/);
  assert.doesNotMatch(partial.result.answer, /编造|虚构/);
  t.mock.restoreAll();
  const resumed = await run(device, '继续', [save, finish], partial.state);
  assert.equal(resumed.result.status, 'succeeded', resumed.result.reason);
  assert.deepEqual(resumed.result.evidence.map(e => e.fields[0].value), ['山间露营', '海边露营']);
  assert.deepEqual(resumed.prompts[0].obs.savedNotes, ['山间露营', '已查看第一张卡片']);
  assert.deepEqual(device.actions, ['swipe']);
  assert.match(resumed.result.answer, /山间露营.*海边露营/);
});

test('a fabricated reference and a title changed during inference are rejected without recording', async t => {
  const device = phone();
  const { result, prompts, records, outcomes } = await run(device, task, [
    ['save_finding', { target: 'n999' }],
    (ref, refs) => { device.results(1); return save(ref, refs); },
    expire(t),
  ]);
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.ok(outcomes.includes('INVALID_ARGUMENTS'));
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.deepEqual(prompts.at(-1).obs.savedNotes, []);
  assert.deepEqual(records, []);
  assert.deepEqual(device.actions, []);
});
