import test from 'node:test';
import assert from 'node:assert/strict';
import { extractChatTask } from '../../../dist/ai/conversation/task-plan.js';

const message = '打开大众点评，搜索羊肉粉，滚动屏幕获取前5个结果的店铺名称，内容可以通过截图或其他手段获取，返回json列表';
const plan = { app: '大众点评', query: '羊肉粉', limit: 5, format: 'json' };
const noop = () => {};
function extract(text, args, options = {}) {
  const decide = async (messages, tools, deadline, count) => {
    count();
    const input = JSON.parse(messages.at(-1).content);
    assert.equal(input.message, text);
    const call = { id: '1', type: 'function', function: {
      name: options.name ?? 'ranked_search',
      arguments: JSON.stringify({ observationId: input.observationId, ...args }),
    } };
    return { role: 'assistant', content: null, tool_calls: Array(options.calls ?? 1).fill(call) };
  };
  return extractChatTask(text, options.previous, decide, Date.now() + 5000, noop, noop);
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

test('unverified model plans do not authorize actions or change the requested count', async () => {
  const rejected = { modelCalls: 1, reason: 'TASK_PLAN_UNVERIFIED' };
  for (const changes of [
    { app: '地图' }, { query: '牛肉粉' }, { query: '大众' }, { limit: 3 }, { limit: 0 }, { limit: 101 },
    { limit: 2.5 }, { limit: '5' }, { format: 'text' }, { app: '' }, { observationId: 'stale' }, { extra: 'tap' },
  ]) assert.deepEqual(await extract(message, { ...plan, ...changes }), rejected, JSON.stringify(changes));
  for (const options of [{ name: 'tap' }, { calls: 2 }, { calls: 0 }])
    assert.deepEqual(await extract(message, plan, options), rejected);
  const query = '5号线';
  assert.deepEqual(await extract('在大众点评搜索「5号线」，列出前三家名字', { ...plan, query }), rejected);
  assert.deepEqual(await extract('在大众点评搜索「羊肉粉面馆」，列出前5家名字', plan), rejected);
  for (const extra of ['按评分排序', '并返回地址', '还要营业时间', '跳过营业中的店', '随后返回桌面'])
    assert.deepEqual(await extract(message + '，' + extra, plan), rejected);
});

test('other tasks preserve the original chat and local-only commands never reach the planner', async () => {
  assert.deepEqual(await extract(message, {}, { name: 'other_task' }), { modelCalls: 1 });
  for (const text of ['运行 demo@2 {"query":"5"}', '不要输入，' + message, '不要滚动，' + message, '只读，' + message])
    assert.deepEqual(await extract(text, plan), { modelCalls: 0 });
  for (const previous of [{ collection: plan }, { review: true }, { lastAction: 'tap' }, { goals: {} }])
    assert.deepEqual(await extract('继续', plan, { previous: { request: message, ...previous } }), { modelCalls: 0 });
});
