import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionIntent } from '../../../dist/execution/intent.js';

function control(label, id = 'target', options = {}) {
  return {
    id, labels: label ? [label] : [], role: 'Button', enabled: true, clickable: true,
    focused: false, secret: false, editable: false, bounds: { x: 20, y: 20, width: 40, height: 40 },
    ...options,
  };
}
const view = (...controls) => ({ app: 'example', window: 'main', width: 100, height: 200, rotation: 0, controls });
const tap = { kind: 'tap', selector: { id: 'target' } };
const point = { kind: 'tap', point: { x: .4, y: .2 } };
const input = { kind: 'input', selector: { id: 'field' }, text: 'Send', replace: true };
const field = control('Send', 'field', { editable: true, role: 'EditText' });
const blocked = /ACTION_NOT_AUTHORIZED/;

test('explicit read-only still permits browsing but excludes edits and toggle writes', () => {
  for (const text of ['只查看设置，禁止修改', '仅浏览', 'Read-only mode.', 'Do not change anything.']) {
    const intent = new ActionIntent(text);
    assert.equal(intent.readOnly, true, text);
    assert.equal(intent.observeOnly, false);
    assert.equal(intent.allowsTarget('显示设置'), true);
    assert.doesNotThrow(() => intent.assertAction(tap, view(control('Details'))));
    assert.doesNotThrow(() => intent.assertAction({ kind: 'swipe' }, view()));
    assert.throws(() => intent.assertAction(input, view(field)), blocked);
    for (const node of [control('Save'), control('Wi-Fi', 'toggle', { checked: true }),
      control('通知', '', { role: 'XCUIElementTypeSwitch' })]) {
      assert.equal(intent.allowsTarget(node), false);
      assert.throws(() => intent.assertAction(point, view(node)), blocked);
    }
  }
  for (const text of ['不要操作手机', '不要点击。', "Don't touch anything", "Don't click."]) {
    const intent = new ActionIntent(text);
    assert.equal(intent.observeOnly, true);
    assert.throws(() => intent.assertAction({ kind: 'swipe' }, view()), blocked);
    assert.doesNotThrow(() => intent.assertAction({ kind: 'waitFor' }, view()));
  }
});

test('ordinary navigation, search and drafting do not authorize a send', () => {
  for (const text of ['浏览并总结', '搜索「删除」', '输入“发送”再点搜索', '只填写草稿，不要发给对方',
    'Type "send" in the field', 'Draft a reply, do not send it.']) {
    const intent = new ActionIntent(text);
    assert.deepEqual(intent.requested, [], text);
    assert.doesNotThrow(() => intent.assertAction(input, view(field)));
    assert.doesNotThrow(() => intent.assertAction(point, view(field)));
    for (const search of [control('搜索', 'submit'), control('Search', 'submitButton'), control('显示', 'display'),
      control('Purchase history', 'order_history'), control('支付记录', 'paymentHistory')])
      assert.doesNotThrow(() => intent.assertAction(point, view(search)));
    assert.equal(intent.allowsTarget('Send'), false);
  }
});

test('negations, requests for confirmation, questions and quoted data never grant authority', () => {
  for (const text of ['别发送', '发给小明前先问我', '发送前请先确认', '只写草稿', '查看已发送的消息', '这条消息发送了吗？',
    '搜索「下单并支付」', '执行脚本「发送」', '给我看看支付记录', '先不要点“删除”', '点击发送，但不要发送',
    '在搜索栏输入发送', '把输入框改成删除', '发送按钮在哪里', '请帮我查看下单记录',
    'Search for “send and delete”', "Don't send or delete anything.", 'Wait until I approve, do not send.',
    'Where is Send?', 'Show my purchase history', 'Send it only if I confirm', 'Send it. Actually, do not send it.']) {
    const intent = new ActionIntent(text);
    assert.deepEqual(intent.requested, [], text);
    for (const target of ['发送', '删除', 'Post', 'Pay now', '立即下单', '确认转账', '提交'])
      assert.equal(intent.allowsTarget(target), false, text + ' / ' + target);
  }
});

test('only matching explicit effects can run once, independently of model labels', () => {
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
    assert.equal(intent.allowsTarget(label), true);
    assert.equal(intent.allowsTarget(expected === 'send' ? 'Delete' : 'Send'), false);
    const step = intent.assertAction(tap, view(control(label)));
    assert.equal(step, expected);
    assert.equal(intent.dispatched, undefined);
    assert.equal(intent.assertAction(point, view(control(label))), expected);
    intent.markDispatched(step);
    assert.equal(intent.dispatched, expected);
    assert.equal(intent.allowsTarget(label), false);
    assert.throws(() => intent.assertAction(tap, view(control(label))), blocked);
  }
});

test('a wrapper, normalized id, coordinate tap or innocent model label cannot conceal a real effect', () => {
  const intent = new ActionIntent('只输入一条草稿，禁止发送');
  const wrapper = control('Details');
  for (const node of [control('发 送', 'n'), control('ＳＥＮＤ', 'n'), control('Next', 'pkg:id/btn_send'),
    control('', 'deleteButton'), control('', 'com.example:id/submit_order'), control('', 'chatting_send_btn'),
    control('确认并支付'), control('Confirm and pay')]) {
    const screen = view(wrapper, node);
    assert.equal(intent.allowsTarget(node), false);
    assert.throws(() => intent.assertAction(tap, screen, wrapper), blocked);
    assert.throws(() => intent.assertAction(point, screen, undefined, 'Next'), blocked);
  }
  assert.throws(() => intent.assertAction(point, view(), undefined, 'Next'), blocked);
  assert.doesNotThrow(() => intent.assertAction(point, view(), undefined, 'Next', 'Next'));
  assert.throws(() => intent.assertAction(point, view(), undefined, 'Next', '发送'), blocked);
  const authorized = new ActionIntent('Send the message');
  assert.throws(() => authorized.assertAction(point, view(), undefined, 'Send'), blocked);
  assert.throws(() => authorized.assertAction(point, view(control('Delete')), undefined, 'Send'), blocked);
  assert.equal(authorized.assertAction(point, view(), undefined, 'Send', 'Send'), 'send');
});
