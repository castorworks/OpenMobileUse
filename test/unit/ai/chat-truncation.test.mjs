import assert from 'node:assert/strict';
import test from 'node:test';
import { chatClient, chatRequestTimeout, modelConfig } from '../../../dist/ai/models/chat.js';
import { messagesFor, promptBytes } from '../../../dist/ai/loop/context.js';

const call = { id: 'call', type: 'function', function: { name: 'wait', arguments: '{}' } };
const message = { role: 'assistant', tool_calls: [call] };
const complete = { choices: [{ finish_reason: 'tool_calls', message }] };
const truncated = { choices: [{ finish_reason: 'length', message }] };
const initial = [{ role: 'user', content: 'first observation' }];

test('the service allows enough decoding time for a larger recovery reply', async () => {
  const policy = chatRequestTimeout(true);
  assert.equal(policy(100, 1536), 15000);
  assert.equal(policy(500000, 1536), 25000);
  assert.equal(chatRequestTimeout(false)(500000, 1536), 15000);
  const deadlines = [];
  const decide = chatClient({ baseURL: 'http://localhost', model: 'test',
    requestTimeoutMs(bytes, maxTokens) {
      const ms = policy(bytes, maxTokens);
      deadlines.push(ms);
      return ms;
    },
  }, async () => Response.json(deadlines.length === 1 ? truncated : complete));
  const run = () => decide(initial, [], Date.now() + 5000, () => {});
  await assert.rejects(run(), /MODEL_REPLY_TRUNCATED/);
  await run();
  assert.deepEqual(deadlines, [15000, 30000]);
});

function client(replies, contextTokens, maxRetries = 0) {
  const requests = [];
  let count = 0;
  const config = modelConfig({ baseURL: 'http://localhost', model: 'test', contextTokens });
  const decide = chatClient({ ...config, maxRetries }, async (_, { body }) => {
    requests.push(JSON.parse(body));
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return {
    decide, requests, calls: () => count,
    run: (messages = initial, tools = []) => decide(messages, tools, Date.now() + 5000, () => count++),
    budgets: () => requests.map(request => request.max_tokens),
  };
}

test('a length stop rejects even a complete tool call and only boosts the next fresh decision', async () => {
  const c = client([truncated, truncated, complete, complete]);
  await assert.rejects(c.run(), /MODEL_REPLY_TRUNCATED/);
  assert.equal(c.calls(), 1);
  const fresh = [{ role: 'user', content: 'updated observation' }];
  await assert.rejects(c.run(fresh), /MODEL_REPLY_TRUNCATED/);
  assert.deepEqual(c.requests[1].messages, fresh);
  assert.deepEqual((await c.run()).tool_calls, [call]);
  await c.run();
  assert.deepEqual(c.budgets(), [1536, 3072, 3072, 1536]);
  assert.equal(c.calls(), 4);
});

test('the new UTF-8 prompt and tools cap recovery without lowering the configured input allowance', async () => {
  const c = client([truncated, truncated, complete, complete], 2048);
  const budget = c.decide.contextBytes;
  assert.equal(budget, (2048 - 1536) * 3);
  await assert.rejects(c.run(), /MODEL_REPLY_TRUNCATED/);
  const messages = [{ role: 'user', content: '屏幕'.repeat(140) }];
  const tools = [{ type: 'function', function: { name: 'wait', description: '观察当前界面' } }];
  const bytes = Buffer.byteLength(JSON.stringify([messages, tools]));
  await assert.rejects(c.run(messages, tools), /MODEL_REPLY_TRUNCATED/);
  const full = [{ role: 'user', content: '' }];
  full[0].content = 'x'.repeat(budget - Buffer.byteLength(JSON.stringify([full, tools])));
  await c.run(full, tools);
  await c.run();
  assert.deepEqual(c.budgets(), [1536, 2048 - Math.ceil(bytes / 3), 1536, 1536]);
  assert.equal(c.decide.contextBytes, budget);
});

test('a configured window keeps its reserved vision cost when image dimensions are unavailable', async () => {
  const c = client([truncated, complete], 8192);
  await assert.rejects(c.run(), /MODEL_REPLY_TRUNCATED/);
  await c.run([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'short' } }] }]);
  assert.deepEqual(c.budgets(), [1536, 1536]);
});

test('a fresh screenshot after truncation uses spare capacity after reserving its own tiles', async () => {
  const c = client([truncated, truncated, complete, complete], 4096);
  const picture = { text: '截屏', url: 'data:image/png;base64,' + 'A'.repeat(20000), width: 1024, height: 1536 };
  const small = { ...picture, width: 512, height: 512 };
  const messages = image => messagesFor('go', [], {}, [], c.decide.contextBytes, image);
  await assert.rejects(c.run(messages(small)), /MODEL_REPLY_TRUNCATED/);
  await assert.rejects(c.run(messages(picture)), /MODEL_REPLY_TRUNCATED/);
  await c.run(messages(small));
  await c.run(messages(small));
  const cost = promptBytes('go', {}, [], picture);
  assert.deepEqual(c.budgets(), [1536, 4096 - Math.ceil(cost / 3), 3072, 1536]);
  assert.equal(c.requests[1].messages.at(-1).content[1].image_url.url, picture.url);
});

test('refusals, provider errors and invalid replies do not trigger or prolong the temporary increase', async () => {
  const c = client([
    truncated,
    { choices: [{ finish_reason: 'length', message: { ...message, refusal: 'declined' } }] },
    { ...truncated, error: { message: 'invalid request' } },
    new Response('{'), complete,
  ]);
  for (const expected of [/MODEL_REPLY_TRUNCATED/, /MODEL_REFUSED/, /MODEL_PROVIDER_ERROR/, /MODEL_INVALID_JSON/])
    await assert.rejects(c.run(), expected);
  await c.run();
  assert.deepEqual(c.budgets(), [1536, 3072, 1536, 1536, 1536]);
});

test('transport retries share the boosted request and do not change the retry count', async () => {
  const unavailable = new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
  const c = client([truncated, unavailable, complete, complete], 8192, 1);
  await assert.rejects(c.run(), /MODEL_REPLY_TRUNCATED/);
  assert.equal(c.calls(), 1);
  await c.run();
  await c.run();
  assert.deepEqual(c.budgets(), [1536, 3072, 3072, 1536]);
  assert.equal(c.calls(), 4);
});
