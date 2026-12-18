import assert from 'node:assert/strict';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

const app = 'com.ss.android.ugc.aweme';
const task = '找到点赞超过一万的两个不同视频，整理它们的标题和作者';
const finish = ['finish', { evidence: 'foreground', message: '编造了两个标题' }];
const swipe = ['swipe', { direction: 'up', note: '虚构的第三条视频，点赞 100 万' }];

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

async function run(device, user, actions, previous) {
  const prompts = [], records = [], outcomes = [];
  let state;
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    const refs = tools.find(t => t.function.name === 'save_finding')?.function.parameters.properties.target.enum;
    const ref = id => obs.controls.find(c => c.id === id).ref;
    const action = actions[prompts.length];
    prompts.push({ obs, refs });
    assert.ok(action, 'unexpected extra inference');
    const [name, args] = typeof action === 'function' ? action(ref, refs, deadline) : action;
    const { observationId } = obs;
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: observationId,
      function: { name, arguments: JSON.stringify({ observationId, ...args }) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide,
    AbortSignal.timeout(5000), async step => records.push(step), (_event, outcome) => outcomes.push(outcome), () => true,
    undefined, false, undefined, undefined, undefined, { previous, save: s => { state = structuredClone(s); } });
  return { result, prompts, records, outcomes, state };
}
const save = (ref, refs) => {
  assert.deepEqual(refs, [ref('caption')]);
  return ['save_finding', { target: ref('caption') }];
};
const expire = t => (_ref, _refs, deadline) => {
  t.mock.method(Date, 'now', () => deadline + 1);
  return finish;
};

test('a verified search exposes the first result for collection before any swipe and checks the final home screen', async () => {
  const device = phone(true);
  const { result, prompts, records } = await run(device, '打开抖音，搜索露营，' + task + '，然后返回桌面', [
    ref => ['input_text', { target: ref('search_box'), text: '露营' }],
    ref => ['tap', { target: ref('submit') }],
    save, swipe, save, ['home', {}], finish,
  ]);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.actions, ['input', 'tap', 'swipe', 'home']);
  assert.deepEqual(prompts.map(p => p.obs.taskProgress.count.collected), [0, 0, 0, 1, 1, 2, 2]);
  assert.deepEqual(prompts[5].obs.taskProgress.remaining, ['返回桌面']);
  assert.deepEqual(prompts[6].obs.taskProgress.remaining, []);
  assert.equal(prompts[3].refs, undefined);
  assert.match(result.answer, /山间露营.*@一.*13000/);
  assert.match(result.answer, /海边露营.*@二.*10200/);
  assert.doesNotMatch(result.answer, /编造|虚构/);
  assert.deepEqual(records.filter(r => r.action === 'check').map(r => r.reading?.label),
    ['山间露营', '@一', '1.3万', '海边露营', '@二', '10200']);
});

test('early finishes cannot replace a missing item and the model can finish the collection in one turn', async () => {
  const device = phone();
  const { result, prompts, records } = await run(device, task, [save, swipe, finish, finish, finish, save, finish]);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(prompts.map(p => p.obs.taskProgress.count.collected), [0, 1, 1, 1, 1, 1, 2]);
  assert.deepEqual(device.actions, ['swipe']);
  assert.deepEqual(records.slice(0, -1).filter(r => r.action === 'check').map(r => r.reading.label),
    ['山间露营', '@一', '1.3万', '海边露营', '@二', '10200']);
  assert.deepEqual(records.at(-1), { action: 'check', inApp: device.view.app });
  assert.doesNotMatch(result.answer, /编造|虚构/);
});

test('a gesture and a provider note never count as a finding, and resuming after timeout keeps the verified item', async t => {
  const device = phone();
  const partial = await run(device, task, [save, swipe, finish, expire(t)]);
  assert.equal(partial.result.status, 'needs_review');
  assert.equal(partial.result.reason, 'TIME_BUDGET');
  assert.deepEqual(partial.state.goals.count, { collected: 1, required: 2 });
  assert.match(partial.result.answer, /山间露营/);
  assert.doesNotMatch(partial.result.answer, /编造|虚构/);
  t.mock.restoreAll();
  const resumed = await run(device, '继续', [save, finish], partial.state);
  assert.equal(resumed.result.status, 'succeeded', resumed.result.reason);
  assert.deepEqual(resumed.prompts[0].obs.taskProgress.count, { collected: 1, required: 2 });
  assert.deepEqual(device.actions, ['swipe']);
  assert.match(resumed.result.answer, /山间露营.*\n.*海边露营/);
});

test('a fabricated reference and a title changed during inference are rejected without recording', async t => {
  const device = phone();
  const { result, prompts, records, outcomes } = await run(device, task, [
    ref => ['save_finding', { target: ref('like_count') }],
    (ref, refs) => { device.results(1); return save(ref, refs); },
    finish, expire(t),
  ]);
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.ok(outcomes.includes('INVALID_ARGUMENTS'));
  assert.ok(outcomes.includes('STALE_OBSERVATION'));
  assert.equal(prompts.at(-1).obs.taskProgress.count.collected, 0);
  assert.deepEqual(records, []);
  assert.deepEqual(device.actions, []);
});
