import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionIntent, isWriteTarget } from '../../../dist/execution/intent.js';

function control(label, id = 'target', options = {}) {
  return {
    id, labels: label ? [label] : [], role: 'Button', enabled: true, clickable: true,
    focused: false, secret: false, editable: false, bounds: { x: 20, y: 20, width: 40, height: 40 },
    ...options,
  };
}
test('read-only and observation requests remain distinguishable for planning', () => {
  for (const text of ['只查看设置，禁止修改', '仅浏览', 'Read-only mode.', 'Do not change anything.']) {
    const intent = new ActionIntent(text);
    assert.equal(intent.readOnly, true, text);
    assert.equal(intent.observeOnly, false);
  }
  for (const text of ['不要操作手机', '不要点击。', "Don't touch anything", "Don't click."]) {
    const intent = new ActionIntent(text);
    assert.equal(intent.observeOnly, true);
  }
});

test('ordinary navigation, search and drafting do not imply a send goal', () => {
  for (const text of ['浏览并总结', '搜索「删除」', '输入“发送”再点搜索', '只填写草稿，不要发给对方',
    'Type "send" in the field', 'Draft a reply, do not send it.']) {
    const intent = new ActionIntent(text);
    assert.deepEqual(intent.requested, [], text);
  }
});

test('negations, requests for confirmation, questions and quoted data are not action goals', () => {
  for (const text of ['别发送', '发给小明前先问我', '发送前请先确认', '只写草稿', '查看已发送的消息', '这条消息发送了吗？',
    '搜索「下单并支付」', '执行脚本「发送」', '给我看看支付记录', '先不要点“删除”', '点击发送，但不要发送',
    '在搜索栏输入发送', '把输入框改成删除', '发送按钮在哪里', '请帮我查看下单记录',
    'Search for “send and delete”', "Don't send or delete anything.", 'Wait until I approve, do not send.',
    'Where is Send?', 'Show my purchase history', 'Send it only if I confirm', 'Send it. Actually, do not send it.']) {
    const intent = new ActionIntent(text);
    assert.deepEqual(intent.requested, [], text);
  }
});

test('action goals and write targets are classified for planning', () => {
  for (const [request, label, expected] of [
    ['给小明发送消息', '发送', 'send'], ['Please click “Send”', 'Send', 'send'],
    ['把这张照片删除', '确认删除', 'delete'], ['Delete my draft', 'Delete', 'delete'],
    ['发布这篇文章', '立即发布', 'publish'], ['Post my comment', 'Post', 'publish'],
    ['帮我下单，别支付', '提交订单', 'order'], ['Place the order', 'Buy now', 'order'],
    ['确认付款', '立即支付', 'pay'], ['Pay now', 'Pay', 'pay'],
    ['向张三转账', '确认转账', 'transfer'], ['Transfer the money', 'Transfer', 'transfer'],
    ['提交表单', '提交', 'submit'], ['Submit the form', 'Submit', 'submit'],
  ]) {
    const intent = new ActionIntent(request);
    assert.deepEqual(intent.requested, [expected], request);
    assert.equal(isWriteTarget(control(label)), true);
  }
});
