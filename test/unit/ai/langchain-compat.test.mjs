import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import { chatClient, messagesFor, remember } from '../../../dist/ai/models/chat.js';
import { tool } from '../../../dist/ai/tools/definitions.js';

const call = (id, args) => ({ id, type: 'function', function: { name: 'tap', arguments: args } });
const reply = (...calls) => ({ role: 'assistant', content: null, tool_calls: calls });

function client(...messages) {
  const requests = [];
  const decide = chatClient({ baseURL: 'http://localhost', model: 'test', maxRetries: 0 }, async (_, { body }) => {
    requests.push(JSON.parse(body));
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: messages.shift() }] });
  });
  return { requests, run: (input, tools, options) => decide(input, tools, Date.now() + 5000, () => {}, options) };
}

test('a new image preserves the preceding raw tool arguments, reasoning and linked rejection receipts', async () => {
  const first = {
    ...reply(call('broken', '{"target":'), call('valid', '{ "target": "n1", "observationId": "t1" }')),
    reasoning_content: '核对目标\n再检查当前画面',
  };
  const { run, requests } = client(first, reply(call('next', '{}')));
  const history = [];
  const observe = id => {
    const tools = [tool(id, 'tap', 'Tap', { target: ['n1'] })];
    const image = { width: 100, height: 200, text: 'Screen ' + id, url: 'data:image/png;base64,' + id };
    return run(messagesFor('Choose one', history, { observationId: id }, tools, 8000, image), tools);
  };
  const received = await observe('t1');
  assert.deepEqual(received, first);
  const rejected = '{"outcome":"ONE_ACTION_PER_OBSERVATION"}';
  remember(history, { observationId: 't1' }, received, [rejected, rejected]);
  await observe('t2');
  assert.deepEqual(requests[1].messages, [
    { role: 'system', content: 'Choose one' },
    { role: 'user', content: '{"observationId":"t1"}' },
    first,
    { role: 'tool', tool_call_id: 'broken', content: rejected },
    { role: 'tool', tool_call_id: 'valid', content: rejected },
    { role: 'user', content: '{"observationId":"t2"}' },
    { role: 'user', content: [
      { type: 'text', text: 'Screen t2' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,t2' } },
    ] },
  ]);
});

test('one client rebinds the current tools without mutating the host observation or target enums', async () => {
  const { run, requests } = client(reply(call('a', '{}')), reply(call('b', '{}')));
  const first = [tool('t1', 'tap', 'Tap', { target: ['n1'] }), tool('t1', 'wait', 'Wait')];
  const second = [tool('t2', 'tap', 'Tap', { target: ['v2', 'v3'] })];
  const original = structuredClone([first, second]);
  await run([{ role: 'user', content: '{"observationId":"t1"}' }], first, { observationIdInInput: true });
  await run([{ role: 'user', content: 'next' }], second);
  assert.deepEqual([first, second], original);
  for (const t of original[0]) t.function.parameters.properties.observationId = { type: 'string' };
  assert.deepEqual(requests.map(r => r.tools), original);
});

test('missing or duplicate provider call IDs are rejected before a receipt can be attached', async () => {
  const { run } = client(reply(call(undefined, '{}')), reply(call('same', '{}'), call('same', '{}')));
  for (let i = 0; i < 2; i++)
    await assert.rejects(run([{ role: 'user', content: 'read' }], []), /MODEL_INVALID_TOOL_CALL/);
});

class OfflineModel extends BaseChatModel {
  requests = [];
  constructor(...replies) {
    super({});
    this.replies = replies;
  }
  _llmType() { return 'offline'; }
  bindTools(tools) { return this.withConfig({ tools }); }
  async _generate(messages, { tools, maxTokens }) {
    this.requests.push({ messages, tools, maxTokens });
    const message = this.replies.shift();
    return { generations: [{ text: message.text, message }] };
  }
}

test('native model usage counts reported tokens on successful and truncated decisions', async () => {
  const usage_metadata = { input_tokens: 31, output_tokens: 7, total_tokens: 38,
    input_token_details: { cache_read: 15, cache_creation: 4 } };
  const model = new OfflineModel(
    new AIMessage({ content: 'private', usage_metadata, response_metadata: { model_name: 'offline-test' } }),
    new AIMessage({ content: '', usage_metadata, response_metadata: { finish_reason: 'length' } }),
  );
  const receipts = [];
  const decide = chatClient({ langChain: model }, undefined, undefined, undefined, true, usage => receipts.push(usage));
  const call = () => decide([{ role: 'user', content: 'message' }], [], Date.now() + 5000, () => {});
  await call();
  await assert.rejects(call(), /MODEL_REPLY_TRUNCATED/);
  assert.deepEqual(receipts, [
    { promptTokens: 31, completionTokens: 7, cachedTokens: 15, model: 'offline-test' },
    { promptTokens: 31, completionTokens: 7, cachedTokens: 15 },
  ]);
});

test('a native chat model receives fresh bindings and linked messages while AgentTurn rejects stale actions', async () => {
  const model = new OfflineModel(
    new AIMessage({ content: '', tool_calls: [{ id: 'a', name: 'wait', args: { observationId: 't1' } }] }),
    new AIMessage({ content: '', tool_calls: [{ id: 'b', name: 'tap', args: { observationId: 't1', target: 'n2' } }] }),
  );
  const turn = new AgentTurn(chatClient({ langChain: model }), Date.now() + 5000, () => {});
  const first = [tool('t1', 'wait', 'Wait')], second = [tool('t2', 'tap', 'Tap', { target: ['n2'] })];
  const wait = await turn.next({ instructions: 'Choose one', input: { observationId: 't1' }, tools: first });
  assert.equal(wait.rejected, null);
  wait.commit({ outcome: 'observed' });
  const image = { width: 100, height: 200, text: 'Screen', url: 'data:image/png;base64,AA==' };
  const tap = await turn.next({ instructions: 'Choose one', input: { observationId: 't2' }, tools: second, image });
  assert.equal(tap.rejected, 'STALE_OBSERVATION');
  assert.deepEqual(tap.args, {});
  assert.deepEqual(model.requests.map(r => r.tools), [first, second]);
  const { messages } = model.requests[1];
  assert.deepEqual(messages.map(m => m.constructor), [SystemMessage, HumanMessage, AIMessage, ToolMessage, HumanMessage, HumanMessage]);
  assert.equal(messages[2].tool_calls[0].id, 'a');
  assert.equal(messages[3].tool_call_id, 'a');
  assert.deepEqual(messages[5].content, [{ type: 'text', text: image.text }, { type: 'image_url', image_url: { url: image.url } }]);
});

test('native text requires opt-in and a truncated action never becomes a decision or history', async () => {
  const model = new OfflineModel(new AIMessage('answer'), new AIMessage({
    content: '', response_metadata: { finish_reason: 'length' },
    tool_calls: [{ id: 'cut', name: 'wait', args: { observationId: 't1' } }],
  }), new AIMessage('  answer  '));
  const strict = chatClient({ langChain: model });
  await assert.rejects(strict([], [], Date.now() + 5000, () => {}), /MODEL_TOOL_CALL_REQUIRED/);
  const decide = chatClient({ langChain: model }, undefined, undefined, undefined, true);
  const turn = new AgentTurn(decide, Date.now() + 5000, () => {});
  await assert.rejects(turn.next({ instructions: 'Read', input: { observationId: 't1' },
    tools: [tool('t1', 'wait', 'Wait')] }), /MODEL_REPLY_TRUNCATED/);
  const result = await turn.next({ instructions: 'Read', input: { observationId: 't2' }, tools: [] });
  assert.deepEqual(result.reply, { role: 'assistant', content: 'answer', tool_calls: [] });
  assert.equal(turn.decisions, 1);
  assert.equal(turn.modelCalls, 2);
  assert.equal(model.requests[2].messages.length, 2);
  assert.deepEqual(model.requests.map(r => r.maxTokens), [1536, 1536, 3072]);
});

test('native model deadlines and cancellation hold even when the integration ignores its signal', async () => {
  const model = new OfflineModel();
  model.invoke = async () => sleep(180, new AIMessage('late'));
  const stop = new AbortController();
  const run = (ms, timeout) => chatClient({ langChain: model, requestTimeoutMs: timeout },
    undefined, undefined, stop.signal, true)([], [], Date.now() + ms, () => {});
  await assert.rejects(run(15), /TIME_BUDGET/);
  await assert.rejects(run(2000, 15), /MODEL_REQUEST_TIMEOUT/);
  const pending = run(2000);
  stop.abort();
  await assert.rejects(pending, /CANCELLED/);
  await assert.rejects(run(2000), /CANCELLED/);
});

test('native provider failures never expose provider text or pass partial tool calls to the host', async () => {
  const model = new OfflineModel(
    new AIMessage({ content: 'partial', response_metadata: { stop_reason: 'max_tokens' } }),
    new AIMessage({ content: '', tool_calls: [{ name: 'tap', args: {} }] }),
    new AIMessage({ content: '', tool_calls: [{ id: 'ok', name: 'tap', args: {} }],
      invalid_tool_calls: [{ id: 'partial', name: 'tap', args: '{' }],
      additional_kwargs: { tool_calls: [call('ok', '{}')] } }),
    new AIMessage({ content: 'no', additional_kwargs: { refusal: 'private reason' } }),
  );
  const invoke = chatClient({ langChain: model }, undefined, undefined, undefined, true);
  const run = () => invoke([], [], Date.now() + 3000, () => {});
  await assert.rejects(run(), /MODEL_REPLY_TRUNCATED/);
  await assert.rejects(run(), /MODEL_INVALID_TOOL_CALL/);
  await assert.rejects(run(), /MODEL_INVALID_TOOL_CALL/);
  await assert.rejects(run(), /MODEL_REFUSED/);
  model.invoke = async () => { throw Error('provider returned a secret'); };
  await assert.rejects(run(), { message: 'MODEL_PROVIDER_ERROR' });
});

test('ambient tracing cannot receive model prompts or enable logging on the default path', async t => {
  const model = new OfflineModel(new AIMessage('unreachable'));
  const native = chatClient({ langChain: model });
  const { run } = client(reply(call('a', '{}')), reply(call('b', '{}')));
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected request'); });
  const log = t.mock.method(console, 'log', () => {});
  for (const key of ['LANGSMITH_TRACING', 'LANGCHAIN_VERBOSE']) {
    const previous = process.env[key];
    try {
      process.env[key] = 'true';
      await run([{ role: 'user', content: 'private' }], [tool('t1', 'tap', 'Tap')]);
      await assert.rejects(native([], [], Date.now() + 2000, () => {}), /MODEL_PROVIDER_ERROR/);
      assert.equal(process.env[key], 'true');
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  assert.equal(model.requests.length, 0);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 0);
});
