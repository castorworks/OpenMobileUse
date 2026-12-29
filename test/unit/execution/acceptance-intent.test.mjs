import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import {
  classifyIntent, constrainIntent, messageReceiptRequirement, permitsTool,
} from '../../../dist/ai/conversation/intent.js';

const send = { effect: 'send', condition: 'A new outgoing text', scope: 'Sam', content: 'Hello!', minimum: 'L3' };
const state = { effect: 'state', condition: 'Bookmarked', minimum: 'L3' };

async function classify(request, fields, recordingClause) {
  const turn = new AgentTurn(async (_messages, tools, _deadline, count) => {
    assert.deepEqual(tools.map(t => t.function.name), ['classify_intent']);
    assert.equal(tools[0].function.parameters.properties.criteria.maxItems, 8);
    count();
    const args = { observationId: 'intent', mode: 'operate', effects: [], ...fields };
    return { role: 'assistant', content: null, tool_calls: [{ id: 'i', type: 'function', function: {
      name: 'classify_intent', arguments: JSON.stringify(args),
    } }] };
  }, Date.now() + 5000, () => {});
  const intent = await classifyIntent(request, turn, recordingClause);
  assert.equal(turn.modelCalls, 1);
  return intent;
}

test('one isolated classification keeps repeated outcomes in order, separate from the impact set', async () => {
  const icon = { effect: 'send', condition: 'New smile icon', scope: 'Sam', minimum: 'L3' };
  const criteria = [send, icon, icon, state];
  const request = 'Send Sam “Hello！” then two separate smile icons and bookmark the conversation';
  const intent = await classify(request, { effects: ['send'], criteria });
  assert.deepEqual(intent, { observeOnly: false, requested: ['send'], criteria });
  assert.equal(permitsTool(constrainIntent(intent, { mode: 'observe' }), 'tap'), false);
  assert.deepEqual(await classify('Bookmark this post', { criteria: [state] }),
    { observeOnly: false, requested: [], criteria: [state] });
});

test('a repeated effect list and graphic description preserve two ordered outcomes', async () => {
  for (const content of ['笑脸表情', '😊', null]) {
    const intent = await classify('给 Sam 发消息“Hello!”再发笑脸表情', {
      effects: ['send', 'send'], criteria: [send, { ...send, condition: '新增笑脸表情', content }],
    });
    assert.deepEqual(intent.requested, ['send']);
    assert.equal(intent.criteria.length, 2);
    assert.equal(intent.criteria[0].content, 'Hello!');
    assert.equal(intent.criteria[1].content, undefined);
  }
});

test('one isolated correction can repair criteria without adding effects or losing occurrences', async () => {
  for (const repair of [
    { effects: ['send'], criteria: [send, send] },
    { effects: ['send', 'pay'], criteria: [send, { ...send, effect: 'pay' }] },
    { effects: ['send'], criteria: [send] },
    { effects: ['send'], criteria: [send, { ...send, scope: 'Lee' }] },
  ]) {
    let calls = 0;
    const turn = new AgentTurn(async (messages, tools, _deadline, count) => {
      count();
      assert.deepEqual(tools.map(t => t.function.name), ['classify_intent']);
      assert.equal(messages.length, 2);
      const fields = ++calls === 1 ? { effects: ['send'], criteria: [send, { ...send, scope: 'Lee' }] } : repair;
      return { role: 'assistant', content: null, tool_calls: [{ id: 'i', type: 'function', function: {
        name: 'classify_intent', arguments: JSON.stringify({ observationId: 'intent', mode: 'operate', ...fields }),
      } }] };
    }, Date.now() + 5000, () => {});
    const result = classifyIntent('Send Sam “Hello!” twice', turn);
    if (repair.criteria[1] === send) assert.deepEqual((await result).criteria, [send, send]);
    else await assert.rejects(result, /INVALID_ACTION_INTENT/);
    assert.equal(calls, 2);
  }
});

test('legacy classifiers and ordinary search, draft, read and observe responses need no criteria', async () => {
  assert.deepEqual(await classify('Send it', { effects: ['send'] }), { requested: ['send'], observeOnly: false });
  for (const mode of ['observe', 'read', 'operate']) {
    const result = await classify('Look up a draft', { mode, criteria: [] });
    assert.equal(result.criteria, undefined);
    assert.deepEqual(result.requested, []);
  }
});

test('the host enforces business receipts even if the model requests a weaker threshold', async () => {
  const effects = ['transfer', 'pay', 'order', 'delete', 'publish', 'submit'];
  const criteria = effects.map(effect => ({ effect, condition: 'Result visible', minimum: 'L3' }));
  const intent = await classify('Complete the requested operations', { effects, criteria });
  assert.deepEqual(intent.criteria.map(c => c.minimum), effects.map(() => 'L4'));
  for (const [extra, receipt] of [
    ['确认已送达', 'delivered'], ['Check delivery', 'delivered'],
    ['确认对方已读', 'read'], ['Check the read receipt', 'read'],
  ]) {
    const request = 'Send Sam “Hello!” ' + extra;
    assert.equal(messageReceiptRequirement(request), receipt);
    assert.equal((await classify(request, { effects: ['send'], criteria: [send] })).criteria[0].minimum, 'L4');
  }
  assert.equal(messageReceiptRequirement('Send Sam "delivered"'), undefined);
  assert.equal(messageReceiptRequirement('发给同事「已读」'), undefined);
  assert.equal(messageReceiptRequirement('确认已送达，无需检查已读'), 'delivered');
  assert.equal(messageReceiptRequirement('Send Sam a text without a read receipt'), undefined);
});

test('criteria cannot add, hide or downgrade effects or introduce arbitrary anchors and nested fields', async () => {
  const request = 'Send Sam “Hello!”';
  for (const fields of [
    { effects: [], criteria: [send] }, { effects: ['send', 'pay'], criteria: [send] },
    { effects: ['send'], criteria: [state] }, { mode: 'read', criteria: [state] },
    { mode: 'observe', criteria: [state] }, { effects: ['send'], criteria: Array(9).fill(send) },
    ...[null, [], {}, { ...send, x: 1 }, { ...send, scope: 'Lee' }, { ...send, content: 'Invented' },
      { ...send, minimum: 'L2' }, { ...send, effect: 'search' }, { ...send, condition: ' ' },
      { ...send, scope: { ref: 'n1' } }, { ...send, content: ['Hello!'] }, { ...send, condition: 'x'.repeat(121) }]
      .map(item => ({ effects: ['send'], criteria: [item] })),
  ]) await assert.rejects(classify(request, fields), /INVALID_ACTION_INTENT/);
  await assert.rejects(classify('Record this clip', {
    recording: 'video', recordingTarget: 'this clip', criteria: [state],
  }, 'Record this clip'), /INVALID_ACTION_INTENT/);
});
