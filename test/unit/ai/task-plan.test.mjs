import test from 'node:test';
import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import { extractChatTask } from '../../../dist/ai/conversation/task-plan.js';
import { retryDelay } from '../../../dist/ai/conversation/retry.js';

const message = '打开大众点评，搜索羊肉粉，滚动屏幕获取前5个结果的店铺名称，内容可以通过截图或其他手段获取，返回json列表';
const plan = { app: '大众点评', query: '羊肉粉', limit: 5, format: 'json' };
const noop = () => {};

function mockBackoff(t) {
  let now = Date.now();
  const delays = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(timers, 'setTimeout', async ms => {
    delays.push(ms);
    now += ms;
  });
  return delays;
}

function reply(args, { name = 'ranked_search', calls = 1 } = {}) {
  const call = { id: '1', type: 'function', function: {
    name, arguments: JSON.stringify({ observationId: 'plan', ...args }),
  } };
  return { role: 'assistant', content: null, tool_calls: Array(calls).fill(call) };
}

function extract(text, args, options = {}) {
  const decide = async (messages, tools, deadline, count) => {
    count();
    const input = JSON.parse(messages.at(-1).content);
    assert.equal(input.message, text);
    return reply(args, options);
  };
  return extractChatTask(text, options.previous, decide, Date.now() + (options.budget ?? 5000), noop, noop);
}

test('the planner supplies the app, literal query, result count and response format across phrasings', async () => {
  for (const text of [
    message,
    '最靠前的五家叫什么？去大众点评查「羊肉粉」，给个 JSON 数组。',
    '羊肉粉 · 大众点评 · 前５个名字 · JSON',
    'Give me a JSON array of the first five names for “羊肉粉” on 大众点评.',
  ]) assert.deepEqual(await extract(text, plan), { modelCalls: 1, collection: plan }, text);
  const query = '羊肉粉，返回桌面，搜索咖啡';
  assert.deepEqual(await extract(message.replace(plan.query, '「' + query + '」'), { ...plan, query }),
    { modelCalls: 1, collection: { ...plan, query } });
});

test('unverified model plans do not authorize actions or change the requested count', async t => {
  mockBackoff(t);
  const check = (text, args, options) => extract(text, args, { ...options, budget: 100 });
  const rejected = { modelCalls: 1, reason: 'TIME_BUDGET' };
  for (const changes of [
    { app: '地图' }, { query: '牛肉粉' }, { query: '大众' }, { limit: 3 }, { limit: 0 }, { limit: 101 },
    { limit: 2.5 }, { limit: '5' }, { format: 'text' }, { app: '' }, { observationId: 'stale' }, { extra: 'tap' },
  ]) assert.deepEqual(await check(message, { ...plan, ...changes }), rejected, JSON.stringify(changes));
  for (const options of [{ name: 'tap' }, { calls: 2 }, { calls: 0 }])
    assert.deepEqual(await check(message, plan, options), rejected);
  const query = '5号线';
  assert.deepEqual(await check('在大众点评搜索「5号线」，列出前三家名字', { ...plan, query }), rejected);
  assert.deepEqual(await check('在大众点评搜索「羊肉粉面馆」，列出前5家名字', plan), rejected);
  for (const extra of ['按评分排序', '并返回地址', '还要营业时间', '跳过营业中的店', '随后返回桌面'])
    assert.deepEqual(await check(message + '，' + extra, plan), rejected);
});

test('the planner retries unusable replies and transport failures without replaying untrusted arguments', async t => {
  const delays = mockBackoff(t);
  const deadline = Date.now() + 60_000;
  const prompts = [];
  const failures = [
    'MODEL_INVALID_JSON', 'MODEL_REPLY_TRUNCATED', 'MODEL_INVALID_TOOL_CALL', 'MODEL_TOOL_CALL_REQUIRED',
    'MODEL_NETWORK_ERROR', 'MODEL_REQUEST_TIMEOUT', 'MODEL_HTTP_408', 'MODEL_HTTP_429',
    'MODEL_HTTP_500', 'MODEL_HTTP_502', 'MODEL_HTTP_503', 'MODEL_HTTP_504',
  ];
  const result = await extractChatTask(message, undefined, async (messages, tools, until, count) => {
    prompts.push({ messages, until });
    count();
    if (prompts.length <= failures.length) throw Error(failures[prompts.length - 1]);
    if (prompts.length === failures.length + 1) return reply({ ...plan, query: '伪造的关键词' });
    if (prompts.length === failures.length + 2) return reply({ target: '未知控件' }, { name: 'tap' });
    return reply(plan);
  }, deadline, noop, noop);
  assert.deepEqual(result, { collection: plan, modelCalls: failures.length + 3 });
  assert.deepEqual(delays.slice(0, 5), [150, 300, 600, 1200, 2000]);
  assert.ok(delays.slice(5).every(ms => ms === 2000));
  for (const { messages, until } of prompts) {
    assert.equal(until, deadline);
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    assert.deepEqual(JSON.parse(messages[1].content), { observationId: 'plan', message });
    assert.doesNotMatch(messages[0].content, /伪造的关键词|未知控件/);
  }
  assert.notEqual(prompts.at(-1).messages[0].content, prompts[0].messages[0].content);
});

test('the planning deadline caps the last backoff and discards a late valid decision', async t => {
  const delays = mockBackoff(t);
  const result = await extractChatTask(message, undefined, async (_messages, _tools, _until, count) => {
    count();
    return reply({ ...plan, limit: 99 });
  }, Date.now() + 500, noop, noop);
  assert.deepEqual(result, { reason: 'TIME_BUDGET', modelCalls: 3 });
  assert.deepEqual(delays, [150, 300, 50]);
  const late = await extractChatTask(message, undefined, async (_messages, _tools, _until, count) => {
    count();
    await timers.setTimeout(101);
    return reply(plan);
  }, Date.now() + 100, noop, noop);
  assert.deepEqual(late, { reason: 'TIME_BUDGET', modelCalls: 1 });
});

test('cancellation interrupts backoff and takes precedence over a model failure', async () => {
  for (const code of ['RUN_TIMEOUT', 'CANCELLED']) {
    const reason = Error(code);
    const stop = new AbortController();
    const waiting = retryDelay(1, Date.now() + 5000, stop.signal);
    stop.abort(reason);
    await assert.rejects(waiting, error => error === reason);
    const controller = new AbortController();
    const task = extractChatTask(message, undefined, async (_messages, _tools, _until, count) => {
      count();
      controller.abort(reason);
      throw Error('MODEL_NETWORK_ERROR');
    }, Date.now() + 5000, noop, noop, controller.signal);
    if (code === 'CANCELLED') await assert.rejects(task, error => error === reason);
    else assert.deepEqual(await task, { reason: 'TIME_BUDGET', modelCalls: 1 });
  }
});

test('a hard service deadline during planning preserves the count and resumes from the user request', async () => {
  let expired = false, checkpoint;
  const check = () => { if (expired) throw Error('RUN_TIMEOUT'); };
  const result = await extractChatTask(message, undefined, async (_messages, _tools, _until, count) => {
    count();
    expired = true;
    return reply(plan);
  }, Date.now() + 5000, check, () => { checkpoint = { request: message }; });
  assert.deepEqual(result, { reason: 'TIME_BUDGET', modelCalls: 1 });
  const resumed = await extractChatTask('继续', checkpoint, async (messages, _tools, _until, count) => {
    count();
    assert.equal(JSON.parse(messages.at(-1).content).message, message);
    return reply(plan);
  }, Date.now() + 5000, noop, noop);
  assert.deepEqual(resumed, { collection: plan, modelCalls: 1 });
});

test('permanent provider and authorization failures never trigger another planning request', async t => {
  const delays = mockBackoff(t);
  for (const code of ['MODEL_HTTP_401', 'MODEL_HTTP_403', 'MODEL_REFUSED', 'MODEL_CONTENT_FILTERED',
    'MODEL_PROVIDER_ERROR', 'CONTEXT_BUDGET']) {
    const result = await extractChatTask(message, undefined, async (_messages, _tools, _until, count) => {
      count();
      throw Error(code);
    }, Date.now() + 5000, noop, noop);
    assert.deepEqual(result, { reason: code, modelCalls: 1 });
  }
  assert.deepEqual(delays, []);
});

test('other tasks preserve the original chat and local-only commands never reach the planner', async () => {
  assert.deepEqual(await extract(message, {}, { name: 'other_task' }), { modelCalls: 1 });
  for (const text of ['运行 demo@2 {"query":"5"}', '不要输入，' + message, '不要滚动，' + message, '只读，' + message])
    assert.deepEqual(await extract(text, plan), { modelCalls: 0 });
  for (const previous of [{ collection: plan }, { review: true }, { lastAction: 'tap' }, { goals: {} }])
    assert.deepEqual(await extract('继续', plan, { previous: { request: message, ...previous } }), { modelCalls: 0 });
});
