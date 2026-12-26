import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chatClient, messagesFor, modelConfig, promptBytes } from '../../../dist/ai/models/chat.js';

const config = { baseURL: 'http://127.0.0.1', model: 'test', requestTimeoutMs: 15 };
const lateReply = JSON.stringify({
  choices: [
    {
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        tool_calls: [{ id: 'late', type: 'function', function: { name: 'wait', arguments: '{}' } }],
      },
    },
  ],
});

test('usage is reported once per successful HTTP response before validating the model decision', async () => {
  const receipts = [];
  const model = 'provider/model-v1';
  const usage = { prompt_tokens: 35, completion_tokens: 7, prompt_cache_hit_tokens: 10,
    prompt_cache_miss_tokens: 25, prompt_tokens_details: { cached_tokens: 10 },
    completion_tokens_details: { reasoning_tokens: 3 }, private: 'not a counter' };
  const message = { role: 'assistant', content: 'answer', reasoning_content: 'private' };
  const samples = [
    { model, usage, choices: [{ finish_reason: 'length', message }] },
    { model, usage: { prompt_tokens: 8, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 5 } },
      choices: [{ finish_reason: 'stop', message: { ...message, refusal: 'unavailable' } }] },
    { model, usage: { prompt_tokens: 1, completion_tokens: 0 }, choices: [{ finish_reason: 'content_filter' }] },
    { usage: { prompt_tokens: 0, completion_tokens: 0 }, choices: [{ finish_reason: 'stop', message }] },
  ];
  const decide = chatClient({ ...config, requestTimeoutMs: 2000 }, async () => Response.json(samples.shift()),
    undefined, undefined, true, receipt => receipts.push(receipt));
  const call = () => decide([{ role: 'user', content: 'private' }], [], Date.now() + 5000, () => {});
  await assert.rejects(call(), /MODEL_REPLY_TRUNCATED/);
  await assert.rejects(call(), /MODEL_REFUSED/);
  await assert.rejects(call(), /MODEL_CONTENT_FILTERED/);
  assert.equal((await call()).content, 'answer');
  assert.deepEqual(receipts, [
    { model, promptTokens: 35, completionTokens: 7, cachedTokens: 10, cacheMissTokens: 25 },
    { model, promptTokens: 8, completionTokens: 0, cachedTokens: 5 },
    { model, promptTokens: 1, completionTokens: 0 },
    { promptTokens: 0, completionTokens: 0 },
  ]);
});

test('usage never guesses counters, copies credentials or counts a failed HTTP attempt', async () => {
  const receipts = [];
  const ok = { prompt_tokens: 12, completion_tokens: 3 };
  const key = 'mock-secret';
  const samples = [undefined, { total_tokens: 15 }, { ...ok, prompt_tokens: '12' },
    { ...ok, completion_tokens: -2 }, { ...ok, prompt_tokens: 4.2 }, { ...ok, completion_tokens: 2 ** 54 },
    { ...ok, prompt_cache_hit_tokens: -2, prompt_cache_miss_tokens: '3', prompt_tokens_details: { cached_tokens: null } }];
  let first = true;
  const decide = chatClient({ ...config, key, maxRetries: 0, requestTimeoutMs: 2000 }, async () => {
    if (first) {
      first = false;
      return Response.json({ usage: ok }, { status: 400 });
    }
    return Response.json({ ...JSON.parse(lateReply), model: key, usage: samples.shift() });
  }, undefined, undefined, false, receipt => receipts.push(receipt));
  const call = () => decide([], [], Date.now() + 5000, () => {});
  await assert.rejects(call(), /MODEL_HTTP_400/);
  const count = samples.length;
  for (let i = 0; i < count; i++) await call();
  assert.deepEqual(receipts, [{ promptTokens: 12, completionTokens: 3 }]);
});

test('a 1M context keeps long history and reserves output without sending host settings to the provider', async () => {
  const options = modelConfig({ ...config, contextTokens: 1_000_000 });
  const decide = chatClient(options, async (_url, { body }) => {
    const request = JSON.parse(body);
    assert.equal(request.max_tokens, 1536);
    assert.equal(request.contextTokens, undefined);
    assert.equal(request.messages.length, 4);
    return new Response(lateReply);
  });
  const history = [
    [{ role: 'user', content: 'old'.repeat(100_000) }],
    [{ role: 'user', content: '屏'.repeat(950_000) }, { role: 'assistant', content: 'ok', tool_calls: [] }],
  ];
  const messages = messagesFor('test', history, { dialogue: [{ user: 'read' }] }, [], decide.contextBytes);
  assert.equal(history.length, 1);
  assert.equal(messages[1].content.length, 950_000);
  await decide(messages, [], Date.now() + 5000, () => {});
  for (const contextTokens of [0, 1536, 1.5, '1000000', Number.NaN])
    assert.throws(() => modelConfig({ ...config, contextTokens }), /context size/);
});

test('dialogue pruning counts escaped UTF-8, keeps whole turns and never drops the latest request', () => {
  const prior = { user: '一"二', assistant: 'three\nfour' };
  const last = { user: '继续' };
  const expected = messagesFor('read', [], { dialogue: [last] }, []);
  const bytes = Buffer.byteLength(JSON.stringify([expected, []]));
  const input = { dialogue: [prior, last] };
  assert.deepEqual(messagesFor('read', [], input, [], bytes), expected);
  assert.throws(() => messagesFor('read', [], input, [], bytes - 1), /CONTEXT_BUDGET/);
  const group = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call', content: 'ok' },
  ];
  const withResult = [expected[0], ...group, expected[1]];
  const limit = Buffer.byteLength(JSON.stringify([withResult, []]));
  assert.deepEqual(messagesFor('read', [group], input, [], limit), withResult);
  assert.deepEqual(input.dialogue, [prior, last]);
});

test('image and tool costs are reserved before selecting history, independent of base64 encoding length', () => {
  const image = { width: 500, height: 400, url: 'data:image/jpeg;base64,' + 'A'.repeat(20_000), text: '当前图像' };
  const screen = { dialogue: [{ user: 'read' }] };
  const tools = [{ type: 'function', function: { name: 'inspect' } }];
  const limit = promptBytes('run', screen, tools, image);
  assert.equal(limit, promptBytes('run', screen, tools, { ...image, url: 'short' }));
  assert.ok(limit < promptBytes('run', screen, tools, { ...image, width: 1000 }));
  const history = [[{ role: 'user', content: 'old' }]];
  const messages = messagesFor('run', history, screen, tools, limit, image);
  assert.equal(history.length, 0);
  assert.equal(messages.at(-1).content[1].image_url.url, image.url);
  assert.throws(() => messagesFor('run', [], screen, tools, limit - 1, image), /CONTEXT_BUDGET/);
});

test('an adaptive read timeout can recover on retry and resets at the next decision', async () => {
  const history = [];
  let calls = 0;
  const decide = chatClient({ ...config, requestTimeoutMs: (_bytes, _tokens, retry) => {
    history.push(retry);
    return retry ? 1000 : 25;
  } }, async (_url, { signal }) => {
    if (++calls === 1) await sleep(500, undefined, { signal });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }] });
  }, undefined, undefined, true);
  for (let i = 0; i < 2; i++) assert.equal((await decide([], [], Date.now() + 3000, () => {})).content, 'done');
  assert.deepEqual(history, [false, true, false]);
});

test('a stalled response body times out and retries with increasing backoff', async () => {
  const attempts = [];
  const transport = async (_url, { signal }) => {
    attempts.push(performance.now());
    return { ok: true, text: () => sleep(150, lateReply, { signal }) };
  };
  const decide = chatClient(config, transport, undefined, undefined, true);

  await assert.rejects(decide([], [], Date.now() + 5000, () => {}), /MODEL_REQUEST_TIMEOUT/);
  assert.equal(attempts.length, 3);
  assert.ok(attempts[1] - attempts[0] >= 300);
  assert.ok(attempts[2] - attempts[1] >= 600);
});

test('the retry limit applies after the initial attempt and honors Retry-After', async () => {
  const transport = async () => new Response(null, { status: 503, headers: { 'Retry-After': '0' } });
  const decide = chatClient({ ...config, requestTimeoutMs: 1000, maxRetries: 5 }, transport);
  let attempts = 0;

  await assert.rejects(decide([], [], Date.now() + 5000, () => attempts++), /MODEL_HTTP_503/);
  assert.equal(attempts, 6);
});

test('a provider cooldown survives a fresh decision and does not end the task before its deadline', async () => {
  const transport = async () => new Response(null, { status: 429, headers: { 'Retry-After': '3' } });
  const decide = chatClient({ ...config, maxRetries: 0 }, transport);
  let attempts = 0;
  await assert.rejects(decide([], [], Date.now() + 5000, () => attempts++), /MODEL_HTTP_429/);
  const deadline = Date.now() + 80;
  await assert.rejects(decide([], [], deadline, () => attempts++), /TIME_BUDGET/);
  assert.ok(Date.now() >= deadline);
  assert.equal(attempts, 1);
});

test('the task deadline ends a model request without retrying', async () => {
  const transport = async (_url, { signal }) => sleep(150, new Response(lateReply), { signal });
  const decide = chatClient({ ...config, requestTimeoutMs: 1000 }, transport);
  let attempts = 0;

  await assert.rejects(decide([], [], Date.now() + 30, () => attempts++), /TIME_BUDGET/);
  assert.equal(attempts, 1);
});

test('stopping during backoff cancels the model request', async () => {
  const stop = new AbortController();
  const transport = async () => {
    throw new Error('connection reset');
  };
  const decide = chatClient(config, transport, undefined, stop.signal);
  let attempts = 0;

  const stopped = assert.rejects(decide([], [], Date.now() + 5000, () => attempts++), /CANCELLED/);
  await sleep(20);
  stop.abort();
  await stopped;
  assert.equal(attempts, 1);
});
