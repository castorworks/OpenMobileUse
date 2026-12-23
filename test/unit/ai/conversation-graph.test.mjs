import assert from 'node:assert/strict';
import test from 'node:test';
import { CompiledStateGraph } from '@langchain/langgraph';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { runConversationGraph } from '../../../dist/ai/conversation/graph.js';

test('a conversation routes through LangGraph without exposing observations, prompts or results', async t => {
  const states = [];
  t.mock.method(CompiledStateGraph.prototype, 'invoke', async function (input, options) {
    assert.equal(this.checkpointer, false);
    assert.deepEqual(options.callbacks, []);
    const stream = await this.stream(input, { ...options, streamMode: 'values' });
    for await (const state of stream) states.push(state);
    return states.at(-1);
  });
  const seen = [];
  const device = {
    async snapshot() {
      return {
        app: 'example.private', window: 'main', width: 200, height: 400, rotation: 0,
        controls: [{
          id: seen.length ? 'replacement' : 'first', role: 'Button', labels: ['private label'], enabled: true,
          editable: false, focused: false, secret: false, bounds: { x: 10, y: 10, width: 50, height: 20 },
        }],
      };
    },
    perform: assert.fail,
  };
  const decide = async (messages, _tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    seen.push(obs.controls[0].id);
    if (seen.length === 1) throw Error('MODEL_INVALID_JSON');
    const args = { observationId: obs.observationId, completion: 'complete', evidence: obs.controls[0].ref, message: '已核对页面。' };
    return { role: 'assistant', content: null, tool_calls: [
      { type: 'function', id: 'last', function: { name: 'finish', arguments: JSON.stringify(args) } },
    ] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user: '查看当前页面' }],
    decide, AbortSignal.timeout(5000), async () => {}, () => {}, () => true);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(seen, ['first', 'replacement']);
  assert.deepEqual(states, ['observe', 'decide', 'retry', 'observe', 'decide', 'act', '__end__'].map(next => ({ next })));
});

const flow = {
  checkTime() {},
  async observe() { return { round: 'fresh' }; },
  async decide() { return 'tap'; },
  retryResult() {},
  retryError() {},
  retry: assert.fail,
  act: assert.fail,
};

test('cancellation between decision and dispatch stops the graph before act', async () => {
  const controller = new AbortController();
  const cancelled = Error('CANCELLED');
  await assert.rejects(runConversationGraph({
    ...flow,
    checkTime() { controller.signal.throwIfAborted(); },
    async decide() { controller.abort(cancelled); return 'tap'; },
  }), error => error === cancelled);
});

test('an uncertain dispatch preserves its original cause and is never replayed', async () => {
  const unknown = Error('ACTION_OUTCOME_UNKNOWN', { cause: Error('FIELD_NOT_CLEARED') });
  let attempts = 0;
  await assert.rejects(runConversationGraph({
    ...flow,
    async act() { attempts++; throw unknown; },
  }), error => error === unknown);
  assert.equal(attempts, 1);
});

test('environment tracing selects local routing before any device work', async t => {
  const previous = process.env.LANGSMITH_TRACING;
  process.env.LANGSMITH_TRACING = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.LANGSMITH_TRACING;
    else process.env.LANGSMITH_TRACING = previous;
  });
  t.mock.method(CompiledStateGraph.prototype, 'invoke', assert.fail);
  let round = 0;
  const steps = [];
  const result = await runConversationGraph({
    ...flow,
    async observe() { return { round: ++round }; },
    async decide(n) { return 'tap-' + n; },
    async act(n, choice) {
      steps.push(choice);
      return n === 1 ? { status: 'needs_review', reason: 'STALE_OBSERVATION' } : { status: 'succeeded' };
    },
    retryResult(result) { return result.reason; },
    async retry(code) { steps.push(code); },
  });
  assert.deepEqual(result, { status: 'succeeded' });
  assert.deepEqual(steps, ['tap-1', 'STALE_OBSERVATION', 'tap-2']);
});
