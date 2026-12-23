import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationGoals, conversationSearch } from '../../../dist/ai/conversation/legacy-goals.js';

const request = '使用微信，搜索微信视频号的 DeepSeek 内容，获取前五条主题';
const channelFirst = '使用微信，用视频号搜索codex，获取前五条视频的主题信息';

test('a plain title request preserves the keyword even without a structured plan', () => {
  for (const field of ['title', '标题']) {
    const message = '打开示例应用，搜索下 java，获取前4条结果的' + field;
    assert.equal(conversationSearch(message).query, 'java');
    const plan = new ConversationGoals(message, 'harmony');
    assert.equal(plan.allowAutomaticRows, true);
    assert.equal(plan.progress.count.required, 4);
  }
  assert.equal(conversationSearch('搜索下周天气').query, '下周天气');
  assert.equal(conversationSearch('搜索「下 java」').query, '下 java');
});

test('the legacy decoder recognizes old Channels proofs, including quoted punctuation', () => {
  for (const [message, query] of [
    [request, 'DeepSeek'],
    [channelFirst, 'codex'],
    ['使用微信，搜索视频号的“茶文化”内容，获取前五条主题', '茶文化'],
    ['搜索微信视频号的「花卉」内容并获取前五条主题', '花卉'],
    ['搜索微信视频号的「A，打开设置」内容', 'A，打开设置'],
    ['搜索微信视频号的 "New York 内容"', 'New York 内容'],
    ['搜索「微信视频号的 DeepSeek 内容」', '微信视频号的 DeepSeek 内容'],
    ['搜索优质内容', '优质内容'],
  ]) {
    assert.deepEqual(conversationSearch(message), { query, firstResult: false }, message);
    const goals = new ConversationGoals(message, 'android');
    const view = { app: 'com.tencent.mm', controls: [] };
    assert.equal(goals.verify(view).reason, 'SEARCH_NOT_SUBMITTED');
    assert.equal(goals.verify(view, { search: query + 'x' }).reason, 'SEARCH_NOT_SUBMITTED');
    assert.equal(goals.verify(view, { search: query, searchApp: view.app }).reason, undefined);
  }
});

test('legacy Channels checkpoints preserve their original query', () => {
  for (const [message, query] of [
    [channelFirst, 'codex'],
    ['在微信搜索「用视频号搜索codex」', '用视频号搜索codex'],
    ['在微信视频号搜索「旅行」，列出前五条标题', '旅行'],
    ['使用微信，在视频号里搜一下优质内容', '优质内容'],
    ['用微信视频号搜索“视频号的推荐内容”', '视频号的推荐内容'],
  ]) assert.equal(conversationSearch(message)?.query, query, message);
  for (const message of [
    '不要用视频号搜索codex', '使用微信，用视频号搜索框输入codex',
    '使用微信，用视频号搜索codex，再搜索天气',
  ]) assert.equal(conversationSearch(message)?.query, undefined, message);
});
