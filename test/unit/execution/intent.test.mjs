import assert from 'node:assert/strict';
import test from 'node:test';
import { isWriteTarget } from '../../../dist/execution/intent.js';

function control(label, id = 'target', options = {}) {
  return {
    id, labels: label ? [label] : [], role: 'Button', enabled: true, clickable: true,
    focused: false, secret: false, editable: false, bounds: { x: 20, y: 20, width: 40, height: 40 },
    ...options,
  };
}
import { assessTap, classifyIntent, constrainIntent, permitsTool } from '../../../dist/ai/conversation/intent.js';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';

const send = { observationId: 'intent', mode: 'operate', effects: ['send'] };
function assessment(request, args, name = 'classify_intent') {
  const turn = new AgentTurn(async (messages, tools, _deadline, count) => {
    assert.deepEqual(tools.map(t => t.function.name), ['classify_intent']);
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    assert.deepEqual(JSON.parse(messages[1].content), { observationId: 'intent', request });
    count();
    return { role: 'assistant', content: null, tool_calls: args.map(value => ({
      id: 'call', type: 'function', function: { name, arguments: JSON.stringify(value) },
    })) };
  }, Date.now() + 5000, () => {});
  return classifyIntent(request, turn);
}

test('the model identifies expected results without any keyword overrides or phone tools', async () => {
  for (const request of [
    '点击发送按钮，不要修改或删除其他聊天记录，不要额外发送其他消息。返回格式：是否发送成功、发送对象名称、实际发送的文本。',
    '点击“发送”按钮实际完成发送。不要只做只读查看。只发给小明一人，不要发给其他联系人或群聊。',
    '在微信给小明发送一条消息。不要修改通讯录或发起通话。',
  ]) {
    assert.deepEqual(await assessment(request, [send]), {
      requested: ['send'], observeOnly: false,
    });
  }
  for (const mode of ['observe', 'read']) {
    const intent = await assessment('仅查看，不要操作', [{ ...send, mode, effects: [] }]);
    assert.equal(intent.observeOnly, mode === 'observe');
    assert.equal(intent.readOnly, true);
    assert.deepEqual(intent.requested, []);
  }
  const draft = await assessment('输入草稿，先不要发', [{ ...send, effects: [] }]);
  assert.deepEqual(draft.requested, []);
});

test('caller restrictions can only narrow the classified permissions', () => {
  const message = { observeOnly: false, requested: ['send'], forbiddenEffects: ['delete'] };
  const scope = constrainIntent(message, { mode: 'operate', forbiddenEffects: ['send'] });
  assert.deepEqual(scope.forbiddenEffects, ['delete', 'send']);
  assert.equal(assessTap(scope, control('发送'), undefined, []).allowed, false);
  assert.equal(assessTap(message, control('发送'), undefined, []).allowed, true);
  const read = constrainIntent(message, { mode: 'read' });
  assert.equal(permitsTool(read, 'input_text'), false);
  assert.equal(permitsTool(read, 'tap'), true);
  assert.equal(assessTap(read, control('发送'), undefined, []).allowed, false);
  assert.equal(assessTap(read, control('返回'), undefined, []).allowed, true);
  const passive = constrainIntent({ ...message, observeOnly: true }, { mode: 'operate' });
  assert.equal(permitsTool(passive, 'tap'), false);
  assert.equal(permitsTool(passive, 'finish'), true);
});

test('reading system indicators is a display preference and grants no extra actions', async () => {
  const intent = await assessment('Is the phone charging?', [
    { observationId: 'intent', mode: 'observe', effects: [], statusBar: 'read' },
  ]);
  assert.equal(intent.readStatusBar, true);
  assert.equal(permitsTool(intent, 'tap'), false);
  assert.equal((await assessment('Type "battery level"', [{ ...send, effects: [], statusBar: 'ignore' }])).readStatusBar, false);
  await assert.rejects(assessment('test', [{ ...send, statusBar: 'tap' }]), /INVALID_ACTION_INTENT/);
});

test('invalid assessment responses are rejected', async () => {
  for (const replies of [[], [send, send], [{}], [{ ...send, effects: ['unknown'] }],
    [{ ...send, effects: ['send', 'send'] }], [{ ...send, admin: true }],
    [{ ...send, mode: 'observe' }], [{ ...send, mode: 'read' }], [{ ...send, mode: 'invalid' }]]) {
    await assert.rejects(assessment('test', replies), /INVALID_ACTION_INTENT/);
  }
  await assert.rejects(assessment('test', [send], 'tap'), /INVALID_ACTION_INTENT/);
});

test('OCR labels identify state changes independently of instruction parsing and native IDs', () => {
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
