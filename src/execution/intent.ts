import type { Control } from '../devices/types.js';

// Classify on-screen controls only. These labels cannot grant user permission.
const actions = {
  transfer: /^(?:转账|汇款|打款|transfer\b|send money\b)/,
  pay: /^(?:支付(?!宝)|付款|付钱|扣款|pay\b|confirm payment\b|make (?:a )?payment\b)/,
  order: /^(?:下单|订购|购买|买下|提交订单|确认订单|结算|place (?:an? |the |my |this )?order\b|confirm order\b|submit order\b|buy\b|purchase\b|order\b|checkout\b|check out\b)/,
  delete: /^(?:删除|删掉|清空|移除|销毁|注销|卸载|抹掉|delete\b|remove\b|erase\b|uninstall\b|move to trash\b)/,
  publish: /^(?:发布|发表|发帖|发朋友圈|公开分享|publish\b|post\b)/,
  send: /^(?:发送|发给|发(?:一?[条封]|一个消息|消息|短信|微信|邮件)|转发|寄出|send\b|forward\b)/,
  submit: /^(?:提交(?!搜索|查询)|submit\b(?! (?:the )?(?:search|query)\b))/,
};
export type Impact = keyof typeof actions;
export const impacts = Object.keys(actions) as Impact[];

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '')
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '').trim();
}

function effect(text: string) {
  if (/^(?:发送|购买|支付|付款|发布|删除|下单|转账)(?:记录|历史|状态|成功|失败|详情)|^(?:order|post|purchase|transfer|payment) (?:status|details|history|page|list|number|title|body|id)\b/.test(text)) return;
  const action = text.replace(/^(?:(?:立即|马上|现在|直接|一键|永久|彻底|确定|确认并?|继续|去|最终|重新|批量)|(?:confirm(?: and)?|proceed to|permanently|immediately|now)\s+)+/, '');
  return impacts.find(kind => actions[kind].test(text) || actions[kind].test(action));
}

function identifier(node: Control) {
  const id = node.id.split('/').at(-1)!;
  return normalize(id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.:-]+/g, ' '))
    .replace(/^(?:(?:btn|button|action|menu|icon|iv|tv|fab|chat|chatting|msg|message) )+/, '');
}

const search = /^(?:搜索|查询|search)(?:[, ]*\s*(?:按钮|button))?$/;
const mutating = /^(?:保存|更改|修改|修改密码|编辑|关注|点赞|收藏|同意|授权|开启|启用|停用|禁用|清除|重置|加入购物车|添加|订阅|安装|save\b|edit\b|follow\b|like\b|accept\b|allow\b|enable\b|disable\b|reset\b|add\b|subscribe\b|install\b)/;

// Match a whole device status, never a substring in e.g. "not sent",
// "payment failed" or the button that requested the action.
const completed: Record<Impact, RegExp> = {
  transfer: /^(?:已转账|转账成功|汇款成功|transfer (?:successful|complete|completed)|money sent)$/,
  pay: /^(?:已支付|已付款|支付成功|付款成功|paid|payment (?:successful|complete|completed))$/,
  order: /^(?:已下单|下单成功|订单已提交|订单提交成功|order (?:placed|confirmed|submitted))$/,
  delete: /^(?:已删除|删除成功|已移除|已卸载|deleted|removed|uninstalled|moved to trash)$/,
  publish: /^(?:已发布|发布成功|发表成功|已发表|published|posted|post published)$/,
  send: /^(?:(?:消息)?(?:已发送|发送成功|已送达)|(?:message )?(?:sent|delivered))$/,
  submit: /^(?:已提交|提交成功|submitted|submission successful)$/,
};

export function effectReceipt(effect: Impact, label: string, requirement?: 'read' | 'delivered') {
  const text = normalize(label).replace(/[。.!]$/, '');
  if (effect === 'send' && requirement === 'read') return /^(?:已[读讀]|message read)$/.test(text) ? text : undefined;
  if (effect === 'send' && requirement === 'delivered')
    return /^(?:(?:消息)?已送[达達]|(?:message )?delivered)$/.test(text) ? text : undefined;
  return completed[effect].test(text) ? text : undefined;
}

export function confirmationTarget(label: string) {
  return /^(?:确定|确认|confirm\b)/.test(normalize(label));
}

export function targetImpacts(node?: Control, label?: string): Impact[] {
  const labels = [...(node && !node.editable ? node.labels : []), ...(label ? [label] : [])].map(normalize);
  const id = node && !node.editable ? identifier(node) : '';
  const effects = new Set<Impact>();
  for (const label of labels) {
    const kind = effect(label);
    if (kind) effects.add(kind);
  }
  const idKind = effect(id);
  // Many apps use id="submit" for Search. A specific effect on a native
  // label takes precedence over this generic ID, never over send/delete/etc.
  if (idKind && !(idKind === 'submit' && (effects.size || labels.some(label => search.test(label)))))
    effects.add(idKind);
  return [...effects];
}

function writesTextOrState(label: string) {
  return mutating.test(label) || /^(?:粘贴|貼上|黏贴|剪切|剪下|cut\b|paste\b)/.test(label);
}

export function isWriteTarget(node: Control | string) {
  if (typeof node === 'string') {
    const label = normalize(node);
    return !!effect(label) || writesTextOrState(label);
  }
  if (node.editable) return false;
  const toggle = node.checked !== undefined || /Switch|Toggle|CheckBox|RadioButton/i.test(node.role);
  return toggle || targetImpacts(node).length > 0 || writesTextOrState(identifier(node)) ||
    node.labels.some(label => writesTextOrState(normalize(label)));
}
