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

test('asking for a reply does not grant permission to send on the phone', () => {
  for (const text of ['打开微信，搜索 DeepSeek，把结果发给我', '发给我', '请将内容发送给我看看',
    'Search for DeepSeek and send me the results.', 'Please send me a summary.']) {
    assert.deepEqual(new ActionIntent(text).requested, [], text);
  }
  for (const text of ['把结果发给我的同事', '发给小明', '点击发送', '给小明发送消息',
    'Send Megan the results.', 'Please send a message to my colleague.', '发给我，然后点击发送']) {
    assert.deepEqual(new ActionIntent(text).requested, ['send'], text);
  }
});

test('OCR labels retain write protections independently of instruction parsing and native IDs', () => {
  for (const label of ['发给我', '确 认 支 付', 'Send me a copy', '删除', '加入购物车', '关注', 'Allow',
    '粘贴', '剪切', '貼上', 'Cut', 'Ｐａｓｔｅ']) {
    assert.equal(isWriteTarget(label), true, label);
    assert.equal(isWriteTarget(control(label)), true, label);
  }
  for (const label of ['搜索', '历史记录', '支付记录', 'Order status', 'Read more', 'btn_send']) {
    assert.equal(isWriteTarget(label), false, label);
  }
  assert.equal(isWriteTarget(control('搜索', 'btn_send')), true);
  assert.equal(isWriteTarget(control('搜索', 'submit')), false);
  assert.equal(isWriteTarget(control('发送', 'field', { editable: true })), false);
  assert.equal(isWriteTarget(control('通知', 'alerts', { checked: false })), true);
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
