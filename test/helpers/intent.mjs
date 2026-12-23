import { runConversation as run } from '../../dist/ai/conversation/conversation.js';
export { conversationTimeLimitMs } from '../../dist/ai/conversation/conversation.js';

// Device-loop fixtures start after the isolated intent call. Keep the scripted
// model replies and call counts specific to the behavior under test.
const fixtures = new Map([
  ['只查看夜间模式状态，不要修改', { readOnly: true, forbidInput: true }],
  ['只查看页面，不要改动', { readOnly: true, forbidInput: true }],
  ['不要操作手机，描述当前画面', { observeOnly: true, readOnly: true, forbidInput: true }],
  ['搜索猫咪，不要输入', { forbidInput: true }],
  ['发送消息', { requested: ['send'] }],
  ['打开微信，给 ricl 发消息，说你好', { requested: ['send'] }],
  ['给 alex 发消息，说你好', { requested: ['send'] }],
  ['帮我下单，别支付', { requested: ['order'] }],
]);

export function runConversation(...args) {
  const request = args[3].at(-1)?.user;
  const intent = { requested: [], ...fixtures.get(request) };
  args[13] = { intent: { ...intent, hasForbiddenWrites: !!intent.forbidInput }, ...args[13] };
  return run(...args);
}

export function intentReply(body) {
  if (body.tools?.[0]?.function.name !== 'classify_intent') return;
  const { request, observationId } = JSON.parse(body.messages.at(-1).content);
  const effects = ['Delete my draft', 'Delete the latest message'].includes(request) ? ['delete'] : [];
  const read = request === '打开 example.settings，然后只查看夜间模式';
  const args = { observationId, mode: read ? 'read' : 'operate', input: read ? 'deny' : 'allow',
    effects, scope: 'unrestricted' };
  return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
    id: 'intent', type: 'function', function: { name: 'classify_intent', arguments: JSON.stringify(args) },
  }] } }] };
}
