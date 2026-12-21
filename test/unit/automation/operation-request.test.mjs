import assert from 'node:assert/strict';
import test from 'node:test';
import { isRetiredInvocation, localOperation } from '../../../dist/ai/conversation/local.js';

test('only explicit requests bind local actions, with literal destinations in either language', () => {
  for (const [zh, en, expected] of [
    ['把当前输入框的文字填入「地图」的「搜索」输入框', 'Transfer current text to 搜索 in 地图',
      { kind: 'handoffText', appName: '地图', label: '搜索' }],
    ['请帮我关闭弹窗。', 'Dismiss the popup', { kind: 'dismissPopup' }],
    ['跳过开屏广告', 'Skip the ad', { kind: 'skipAd' }],
  ]) {
    for (const query of [zh, en]) {
      assert.equal(isRetiredInvocation(query), false);
      assert.deepEqual(localOperation(query), expected);
    }
  }
});

test('literal binding rejects negations, questions and compound instructions', () => {
  for (const query of ['请问如何关闭弹窗', '是否跳过广告？', '禁止跳过广告', '把当前输入框的内容填入「地图」的「搜索」并提交',
    'Do not dismiss the popup', 'Skip the ad then close the app', 'Transfer current text to Search in Maps and send']) {
    assert.equal(localOperation(query), undefined, query);
  }
});

test('commands with private arguments are rejected even when followed by another task', () => {
  for (const query of ['请执行脚本「路线」', '帮我回放我的录制脚本 查找联系人', '运行路线脚本！',
    'Please replay my recorded script Contacts', 'run demo.old@1 then check', '运行 demo.old@2 {"x":"私密数据"}',
    'run omu.skip-ad@1', 'run script:92df1f15-5136-4be9-90ed-b4bbde24b9aa']) {
    assert.equal(isRetiredInvocation(query), true, query);
    assert.equal(localOperation(query), undefined);
  }
  for (const query of ['查找联系人', '搜索「运行 demo.old@1」', 'Show a description of the script', '如何编写脚本'])
    assert.equal(isRetiredInvocation(query), false, query);
});
