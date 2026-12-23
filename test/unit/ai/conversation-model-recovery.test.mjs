import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import timers from 'node:timers/promises';
import { chatClient } from '../../../dist/ai/models/chat.js';
import { conversationTimeLimitMs, runConversation } from '../../../dist/ai/conversation/conversation.js';

function reply(finish_reason, fields) {
  return Response.json({ choices: [{ finish_reason, message: { role: 'assistant', ...fields } }] });
}

function action(observationId, name, args) {
  return reply('tool_calls', {
    tool_calls: [
      {
        id: observationId,
        type: 'function',
        function: { name, arguments: chatArguments(name, observationId, args) },
      },
    ],
  });
}

async function run(respond, updateDuringFirstReply = false) {
  const observations = [], records = [], events = [];
  let screen = 'first';
  const device = {
    async snapshot() {
      return {
        app: 'example.feed',
        window: 'main',
        width: 200,
        height: 400,
        rotation: 0,
        controls: [
          {
            id: screen,
            labels: [screen],
            role: 'Button',
            enabled: true,
            editable: false,
            focused: false,
            secret: false,
            bounds: { x: 2, y: 2, width: 30, height: 30 },
          },
        ],
      };
    },
    async perform() {
      screen = 'after-swipe';
    },
  };
  const transport = async (_url, options) => {
    const observation = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    observations.push(observation);
    const response = respond(observation, observations.length);
    if (updateDuringFirstReply && observations.length === 1) screen = 'updated';
    return response;
  };
  const decide = chatClient(
    { baseURL: 'http://localhost', model: 'test' }, transport, undefined, undefined, true,
  );
  const result = await runConversation(
    device, 'android:test', 'android', [{ user: '查看当前页面' }], decide, new AbortController().signal,
    async (step) => records.push(step), (_name, status) => events.push(status), () => true,
  );
  return { result, observations, records, events };
}

for (const [code, invalid] of [
  ['MODEL_INVALID_JSON', () => new Response('{')],
  ['MODEL_TOOL_CALL_REQUIRED', () => reply('stop', { content: '' })],
  ['MODEL_INVALID_TOOL_CALL', () => reply('tool_calls', { tool_calls: [{ type: 'function' }] })],
  ['MODEL_REPLY_TRUNCATED', () => reply('length', { content: 'partial' })],
]) {
  test(`${code} gets a new observation before asking the model again`, async () => {
    const { result, observations, records, events } = await run((obs, call) => {
      if (call === 1) return invalid();
      return action(obs.observationId, 'finish', { evidence: obs.controls[0].ref, message: '已看到新页面。' });
    }, true);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(observations.map(obs => obs.controls[0].id), ['first', 'updated']);
    assert.ok(observations[1].modelReplyHint);
    assert.deepEqual(events, [code, 'observed']);
    assert.deepEqual(records, [{
      action: 'check', id: 'updated', role: 'Button', inApp: 'example.feed', reading: { label: 'updated' },
    }]);
  });
}

test('a usable reply after more than three malformed responses still completes the same turn', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const { result, observations, records } = await run((obs, call) => {
    if (call < 5) return reply('length', { content: 'partial' });
    return action(obs.observationId, 'finish', { evidence: obs.controls[0].ref, message: '已读到新页面。' });
  }, true);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 5);
  assert.equal(observations[4].controls[0].id, 'updated');
  assert.ok(observations[4].modelReplyHint);
  assert.deepEqual(records.map(step => [step.action, step.id]), [['check', 'updated']]);
});

test('a series of malformed model replies stops before exhausting the turn', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const { result, records } = await run((obs, call) => call < 8
    ? reply('length', { content: 'partial' }) : action(obs.observationId, 'finish', { evidence: 'foreground', message: 'done' }));
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'MODEL_REPLY_TRUNCATED');
  assert.equal(result.modelCalls, 6);
  assert.deepEqual(records, []);
});

test('an earlier deadline during malformed replies does not promote a swipe note to a finding', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const { result, events, records } = await run((obs, call) => {
    if (call === 1) return action(obs.observationId, 'swipe', { direction: 'up', note: '第一条已读。' });
    if (call === 6) {
      const expired = Date.now() + conversationTimeLimitMs + 1;
      t.mock.method(Date, 'now', () => expired);
    }
    return reply('length', { content: 'partial' });
  });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.doesNotMatch(result.answer, /第一条已读/);
  assert.equal(result.modelCalls, 6);
  assert.ok(events.filter(code => code === 'MODEL_REPLY_TRUNCATED').length >= 4);
  assert.deepEqual(records.map(step => step.action), ['swipe']);
});

test('exhausted HTTP retries trigger fresh observation without replaying an earlier swipe', async t => {
  t.mock.method(timers, 'setTimeout', async () => {});
  const { result, events, observations, records } = await run((obs, call) => {
    if (call === 1) return action(obs.observationId, 'swipe', { direction: 'up' });
    if (call <= 4) return new Response(null, { status: 503, headers: { 'retry-after': '0' } });
    return action(obs.observationId, 'finish', { evidence: obs.controls[0].ref, message: '已核实。' });
  });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 5);
  assert.ok(events.includes('MODEL_HTTP_503'));
  assert.notEqual(observations[4].observationId, observations[3].observationId);
  assert.deepEqual(records.map(step => step.action), ['swipe', 'check']);
});

test('plain text without a tool call is followed by another attempt with fresh evidence', async () => {
  const { result, records } = await run((obs, call) => call === 1
    ? reply('stop', { content: '请在手机上解锁。' })
    : action(obs.observationId, 'finish', { evidence: obs.controls[0].ref, message: '已核实。' }), true);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(records.map(step => step.id), ['updated']);
});

test('explicit refusals and permanent provider errors do not trigger another model call', async () => {
  for (const [response, code] of [
    [reply('content_filter', {}), 'MODEL_CONTENT_FILTERED'],
    [reply('stop', { refusal: 'Declined' }), 'MODEL_REFUSED'],
    [Response.json({ error: { message: 'request declined' } }), 'MODEL_PROVIDER_ERROR'],
    [new Response(null, { status: 401 }), 'MODEL_HTTP_401'],
  ]) {
    const { result } = await run(() => response);
    assert.equal(result.modelCalls, 1);
    assert.equal(result.reason, code);
  }
});
