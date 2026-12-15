import assert from 'node:assert/strict';
import test from 'node:test';
import { messagesFor, remember } from '../../../dist/ai/loop/context.js';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import { chatClient } from '../../../dist/ai/models/chat.js';
import { tool } from '../../../dist/ai/tools/definitions.js';

const request = (observationId) => ({
  instructions: 'Choose one action.', input: { observationId }, tools: [tool(observationId, 'wait', 'Wait.')],
});
const reply = (observationId, ...ids) => ({
  role: 'assistant', content: null, tool_calls: ids.map(id => ({
    id, type: 'function', function: { name: 'wait', arguments: JSON.stringify({ observationId }) },
  })),
});
const receipts = messages => messages.filter(m => m.role === 'tool')
  .map(m => [m.tool_call_id, JSON.parse(m.content).outcome]);
const turnFor = (decide, check = () => {}) => new AgentTurn(decide, Date.now() + 5000, check);

test('one inference or unsettled decision at a time, including late commits from the previous step', async () => {
  const pending = Promise.withResolvers();
  const prompts = [];
  const turn = turnFor(async messages => {
    prompts.push(messages);
    return prompts.length === 1 ? pending.promise : reply('t2', 'b');
  });
  const first = turn.next(request('t1'));
  await assert.rejects(turn.next(request('t2')), /DECISION_PENDING/);
  pending.resolve(reply('t1', 'a'));
  const a = await first;
  assert.equal(a.rejected, null);
  assert.deepEqual(a.args, { observationId: 't1' });
  await assert.rejects(turn.next(request('t2')), /DECISION_PENDING/);
  a.commit({ outcome: 'first' });
  const late = () => a.commit({ outcome: 'late' });
  assert.throws(late, /DECISION_ALREADY_SETTLED/);
  const b = await turn.next(request('t2'));
  assert.throws(late, /DECISION_ALREADY_SETTLED/);
  b.commit({ outcome: 'second' });
  await turn.next(request('t3'));
  assert.equal(prompts.length, 3);
  assert.deepEqual(receipts(prompts[2]), [['a', 'first'], ['b', 'second']]);
});

test('multiple calls each get a rejection receipt, plain text gets none and an absent tool cannot run', async () => {
  const pair = reply('t1', 'a', 'b');
  const text = { role: 'assistant', content: 'Please check.', tool_calls: [] };
  const answers = [pair, text, reply('t3', 'c')];
  let prompt;
  const turn = turnFor(async messages => { prompt = messages; return answers.shift(); });
  const a = await turn.next(request('t1'));
  assert.equal(a.rejected, 'ONE_ACTION_PER_OBSERVATION');
  assert.deepEqual(a.args, {});
  assert.throws(() => remember([], {}, pair, ['one']), /MISSING_TOOL_RECEIPT/);
  a.commit({ outcome: a.rejected });
  const b = await turn.next(request('t2'));
  assert.equal(b.reply.content, text.content);
  assert.equal(b.callId, undefined);
  assert.deepEqual(b.args, {});
  b.commit({ outcome: 'need_tool' });
  const c = await turn.next({ ...request('t3'), tools: [] });
  assert.equal(c.rejected, 'TOOL_UNAVAILABLE');
  assert.deepEqual(c.args, {});
  assert.deepEqual(receipts(prompt), [['a', a.rejected], ['b', a.rejected]]);
  assert.equal(prompt.at(-2).content, text.content);
});

test('failed projection and failed inference discard staged pruning and retain committed history', async () => {
  const prompts = [];
  const turn = turnFor(async (messages, tools, deadline, count) => {
    count();
    prompts.push(messages);
    if (prompts.length === 2) throw Error('MODEL_REQUEST_TIMEOUT');
    return reply('t1', 'a');
  });
  const first = await turn.next({ ...request('t1'), historyInput: { saved: true } });
  first.commit({ outcome: 'saved' });
  await assert.rejects(turn.nextProjected(history => {
    assert.throws(() => { history[0][1].tool_calls[0].function.name = 'forged'; }, TypeError);
    history.length = 0;
    throw Error('CONTEXT_BUDGET');
  }), /CONTEXT_BUDGET/);
  await assert.rejects(turn.nextProjected(history => {
    assert.equal(history.length, 1);
    const messages = messagesFor('retry', history, {}, [], { historyBytes: 0 });
    return { messages, tools: [], historyInput: () => ({}) };
  }), /MODEL_REQUEST_TIMEOUT/);
  assert.deepEqual(receipts(prompts[1]), []);
  await turn.next(request('t3'));
  assert.deepEqual(JSON.parse(prompts[2][1].content), { saved: true });
  assert.equal(prompts[2][2].tool_calls[0].function.name, 'wait');
  assert.deepEqual(receipts(prompts[2]), [['a', 'saved']]);
  assert.equal(turn.modelCalls, 3);
  assert.equal(turn.decisions, 2);
});

test('a cancellation during inference blocks the returned decision and the next model call', async () => {
  const stop = new AbortController();
  const turn = turnFor(async (_messages, _tools, _deadline, count) => {
    count();
    stop.abort(Error('CANCELLED'));
    return reply('t1', 'a');
  }, () => stop.signal.throwIfAborted());
  await assert.rejects(turn.next(request('t1')), /CANCELLED/);
  await assert.rejects(turn.next(request('t2')), /CANCELLED/);
  assert.equal(turn.modelCalls, 1);
});

test('transport retries count separately and a stale ID is rejected against the exact host schema', async () => {
  const bodies = [];
  const decide = chatClient({ baseURL: 'http://localhost', model: 'test' }, async (_url, { body }) => {
    bodies.push(JSON.parse(body));
    if (bodies.length === 1) return new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: reply('t1', 'a') }] });
  });
  const turn = turnFor(decide);
  const { instructions, input, tools } = request('t2');
  const { decision } = await turn.nextProjected(history => ({
    messages: messagesFor(instructions, history, input, tools), tools,
    options: { observationIdInInput: true }, historyInput: () => input,
  }));
  assert.equal(turn.modelCalls, 2);
  assert.equal(turn.decisions, 1);
  assert.deepEqual(bodies[1].tools[0].function.parameters.properties.observationId, { type: 'string' });
  assert.equal(decision.rejected, 'STALE_OBSERVATION');
  assert.deepEqual(decision.args, {});
});
