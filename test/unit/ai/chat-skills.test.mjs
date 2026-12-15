import assert from 'node:assert/strict';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { conversationContext } from '../../../dist/ai/conversation/context.js';
import { decode } from '../../../dist/ai/tools/definitions.js';

const bluetooth = {
  id: 'omu.bluetooth', version: 1, title: 'Bluetooth', platforms: ['harmony'],
  description: 'Read Bluetooth and return to Settings', fingerprint: 'private-digest',
  keywords: ['private-match'], steps: [{ action: 'input', text: 'private-script' }],
};
const other = { id: 'demo.settings', version: 2, title: 'Settings', platforms: ['harmony'] };
const request = '查看蓝牙状态并返回设置';
const call = (name, args) => ({ name, args });
const invoke = (version = 1) => call('run_skill', { skillId: bluetooth.id, skillVersion: version });
const finish = call('finish', { message: '蓝牙已关闭', evidence: 'foreground' });

async function chat(choose, execute, entries = [bluetooth, other], user = request) {
  let discoveries = 0;
  const actions = [], events = [], prompts = [];
  const view = { app: 'com.huawei.hmos.settings', window: 'main', width: 200, height: 400, rotation: 0, controls: [] };
  const signal = new AbortController();
  const skills = {
    discover: async query => {
      assert.equal(query, user);
      discoveries++;
      return entries;
    },
    async run(item, bounded, verify) {
      await verify();
      actions.push(item);
      if (execute) return execute(signal);
      return { steps: 6, bluetooth: false, internal: 'private-result' };
    },
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const observation = JSON.parse(messages.at(-1).content);
    prompts.push({ messages, tools, observation });
    const choice = choose(prompts.length, view);
    return { role: 'assistant', content: null, tool_calls: [choice].flat().map(({ name, args }, i) => ({
      id: 'call-' + prompts.length + '-' + i, type: 'function',
      function: { name, arguments: JSON.stringify({ observationId: observation.observationId, ...args }) },
    })) };
  };
  const result = await runConversation({ snapshot: async () => structuredClone(view) }, 'harmony:test', 'harmony',
    [{ user: 'unrelated initial question' }, { user }], decide, signal.signal, async () => {},
    (name, status) => events.push({ name, status }), () => true, undefined, false, undefined, undefined, skills);
  return { result, prompts, actions, events, discoveries };
}

test('skill discovery uses only the latest request and returns bounded summaries and verified evidence', async () => {
  const { result, prompts, actions, discoveries } = await chat(n => n === 1 ? invoke() : finish);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(discoveries, 1);
  assert.deepEqual(actions, [bluetooth]);
  assert.equal(prompts.length, 2);
  const [first, next] = prompts;
  assert.match(first.messages[0].content, /run_skill/);
  assert.doesNotMatch(JSON.stringify(prompts), /private-/);
  assert.deepEqual(first.observation.skills.map(item => item.id), [bluetooth.id, other.id]);
  assert.deepEqual(next.observation.skills.map(item => item.id), [other.id]);
  assert.deepEqual(next.observation.lastSkill, {
    id: bluetooth.id, version: 1, status: 'succeeded', steps: 6, bluetooth: false,
  });
  const receipt = JSON.parse(next.messages.find(m => m.role === 'tool').content);
  assert.deepEqual(receipt.skill, next.observation.lastSkill);
});

test('offered versions are paired to their own ID and repeated calls are not dispatched', async () => {
  const replies = [invoke(2), invoke(), invoke(), finish];
  const { prompts, events, actions, result } = await chat(n => replies[n - 1]);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(actions, [bluetooth]);
  assert.deepEqual(events.map(e => e.status), [
    'INVALID_ARGUMENTS', 'dispatched', 'observed', 'INVALID_ARGUMENTS', 'observed',
  ]);
  assert.match(events[2].name, /2\/2/);
  const args = { observationId: 't1', ...invoke().args };
  const decodeArgs = fields => decode(prompts[0].tools, 'run_skill', JSON.stringify({ ...args, ...fields }));
  assert.equal(decodeArgs({}), null);
  assert.equal(decodeArgs({ observationId: 'stale' }), 'STALE_OBSERVATION');
  for (const bad of [{ skillVersion: 1.1 }, { skillVersion: '1' }, { steps: [] }, { script: {} }])
    assert.equal(decodeArgs(bad), 'INVALID_ARGUMENTS');
});

test('workflow evidence is offered only after execution and the host reports the measured switch value', async () => {
  for (const on of [false, true]) {
    for (const evidence of ['lastSkill', 'foreground']) {
      const wrong = call('finish', { evidence, message: on ? '蓝牙已关闭' : '蓝牙已开启' });
      const { prompts, result } = await chat(n => n === 1 ? invoke() : wrong, () => ({ steps: 6, bluetooth: on }));
      const options = prompts.map(({ tools }) => tools.find(t => t.function.name === 'finish')
        .function.parameters.properties.evidence.enum);
      assert.ok(!options[0].includes('lastSkill'));
      assert.ok(options[1].includes('lastSkill'));
      assert.equal(result.status, 'succeeded');
      assert.match(result.answer, on ? /开启/ : /关闭/);
      assert.doesNotMatch(result.answer, on ? /关闭/ : /开启/);
    }
  }
});

test('the model can ignore candidates and cannot combine a workflow with another action', async () => {
  const ignored = await chat(() => call('finish', { message: '已在设置', evidence: 'foreground' }),
    undefined, [bluetooth, other], '打开设置');
  assert.deepEqual(ignored.actions, []);
  assert.equal(ignored.result.status, 'succeeded');
  assert.ok(ignored.prompts[0].tools.some(t => t.function.name === 'run_skill'));
  const { actions, events, result } = await chat(n => n === 1 ? [invoke(), invoke()] : finish);
  assert.deepEqual(actions, []);
  assert.equal(events[0].status, 'ONE_ACTION_PER_OBSERVATION');
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'ONE_ACTION_PER_OBSERVATION');
});

test('an app name alone cannot verify a Bluetooth state reading', async () => {
  for (const user of [request, 'Is Bluetooth enabled?']) {
    const { result, actions } = await chat(() => finish, undefined, [bluetooth], user);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.reason, 'BLUETOOTH_STATE_UNVERIFIED');
    assert.doesNotMatch(result.answer, /已关闭/);
    assert.deepEqual(actions, []);
  }
  const unrelated = await chat(n => n === 1
    ? call('run_skill', { skillId: other.id, skillVersion: other.version })
    : call('finish', { evidence: 'lastSkill', message: '蓝牙已关闭' }), () => ({ steps: 1 }));
  assert.equal(unrelated.result.reason, 'BLUETOOTH_STATE_UNVERIFIED');
});

test('an unrelated platform does not offer the tool or introduce skill instructions', async () => {
  const { prompts, actions } = await chat(() => finish, undefined, [{ ...bluetooth, platforms: ['ios'] }]);
  assert.deepEqual(actions, []);
  assert.doesNotMatch(JSON.stringify(prompts), /run_skill|omu\.bluetooth/);
});

test('after the last candidate runs, only the result and verification guidance remain', async () => {
  const { prompts, result } = await chat(n => n === 1 ? invoke() : finish, undefined, [bluetooth]);
  assert.equal(result.status, 'succeeded');
  const next = prompts[1];
  assert.equal(next.observation.skills, undefined);
  assert.equal(next.tools.some(t => t.function.name === 'run_skill'), false);
  assert.doesNotMatch(next.messages[0].content, /run_skill/);
  assert.match(next.messages[0].content, /lastSkill\.bluetooth/);
});

test('a workflow stops on a changed observation before the first device action', async () => {
  const { actions, result } = await chat((_n, view) => { view.window = 'another'; return invoke(); });
  assert.deepEqual(actions, []);
  assert.equal(result.reason, 'STALE_OBSERVATION');
  assert.equal(result.status, 'needs_review');
});

test('a failed, ambiguous or cancelled multi-step workflow cannot be retried by the model', async () => {
  for (const code of ['ELEMENT_NOT_FOUND', 'SKILL_CHANGED', 'ACTION_OUTCOME_UNKNOWN', 'CANCELLED']) {
    const { result, prompts, actions } = await chat(() => invoke(), signal => {
      if (code === 'CANCELLED') signal.abort();
      throw Error(code);
    });
    assert.equal(result.reason, code);
    assert.equal(prompts.length, 1);
    assert.equal(actions.length, 1);
    assert.notEqual(result.status, 'succeeded');
  }
});

test('a small context drops the skill tool with its summary and cannot authorize trimmed IDs', () => {
  const evidence = { observationId: 't1', controls: [], screenText: [] };
  const metadata = { dialogue: [{ user: 'short request' }], savedNotes: [] };
  const candidates = Array.from({ length: 5 }, (_, i) => ({
    ...bluetooth, id: 'demo.' + i, description: '中'.repeat(240),
  }));
  const tiny = conversationContext(evidence, metadata, [], [], 1000, undefined, candidates);
  assert.deepEqual(tiny.skills, []);
  assert.deepEqual(tiny.tools, []);
  assert.doesNotMatch(JSON.stringify(tiny.messages), /run_skill|demo\./);
  const small = conversationContext(evidence, metadata, [], [], 3400, undefined, candidates);
  assert.ok(small.skills.length > 0 && small.skills.length < candidates.length);
  const offered = small.tools[0].function.parameters.properties.skillId.enum;
  assert.deepEqual(offered, small.skills.map(item => item.id));
  assert.deepEqual(offered, JSON.parse(small.messages.at(-1).content).skills.map(item => item.id));
});
