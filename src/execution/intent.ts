import type { Control } from '../devices/types.js';

// Detect explicit permissions and consequential controls at dispatch.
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
const impacts = Object.keys(actions) as Impact[];

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '')
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '').trim();
}

function effect(text: string) {
  if (/^(?:发送|购买|支付|付款|发布|删除|下单|转账)(?:记录|历史|状态|成功|失败|详情)|^(?:order|post|purchase|transfer|payment) (?:status|details|history|page|list|number|title|body|id)\b/.test(text)) return;
  const action = text.replace(/^(?:(?:立即|马上|现在|直接|一键|永久|彻底|确定|确认并?|继续|去|最终|重新|批量)|(?:confirm(?: and)?|proceed to|permanently|immediately|now)\s+)+/, '');
  return impacts.find(kind => actions[kind].test(text) || actions[kind].test(action));
}

// Treat typed text and search terms as data. A quoted button name
// directly after "tap" is a target and still requires an affirmative command.
function instruction(raw: string) {
  return normalize(raw).replace(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|(?<![a-z])'[^']*'/g,
    (literal, offset, text) => /(?:点击|点按|点|按下|按|(?:tap|click|press)(?: on)?(?: the)?)\s*$/.test(text.slice(0, offset))
      ? literal.slice(1, -1).trim() : '…').replaceAll('’', "'");
}

const negative = /(?:不要|不得|(?<![识分])别|禁止|不许|勿|不用|无需|不必|不需要|暂不|不能|不准|不(?:发|删|下单|付|提交|转账)|\b(?:never|not|don't|without|avoid|no|stop before|before you)\b)/;
const deferred = /(?:之前|前先|前请|先问|等我|等到|要不要|是否|怎么|如何|能否|在哪|什么|已经?(?:发|删|提交|付|下单)|[吗呢]$|\b(?:if|unless|until|before|whether|how to|already|ask me)\b)/;
const draft = /(?:仅|只)(?:需|要|用)?(?:起草|草拟|写|拟|输入|编辑|填写|保存草稿|存草稿)|(?:留在|停在|保存为|存为|存成)草稿|\b(?:draft only|only (?:draft|type|compose)|save as (?:a )?draft|leave .{0,30}as a draft)\b/;
const readOnly = /(?:只读|(?:仅|只)(?:需|要|用|允许)?(?:查看|看|阅读|读取|浏览|检查|核对|查询|观察)|(?:不要|别|禁止|不允许|不)(?:做任何)?(?:更改|修改|改变|改动|切换|写入)|\b(?:read[ -]?only|view[ -]?only|(?:only|just) (?:read|view|look|check|browse)|(?:don't|do not|never|without) (?:change|modify|edit|write|toggle|changing|modifying|editing)|no changes)\b)/;
const observeOnly = /(?:不要|禁止|别|勿|不允许)(?:进行|做)?(?:任何)?(?:操作|触碰|动手机|点击任何|点任何|点击(?=$|\p{P}))|\b(?:do not|don't|never) (?:interact|touch|do anything|(?:tap|click)(?: anything|(?=$|\p{P})))\b/u;
const noInput = /(?:不要|禁止|别|勿|不允许)(?:输入|填写|打字)|\b(?:do not|don't|never) (?:type|enter|fill)\b/;

function requestedEffects(text: string) {
  const requested = new Set<Impact>();
  const forbidden = new Set<Impact>();
  for (const clause of text.split(/[，,。.;；!?！？\n]|但是?|而且|\bbut\b/)) {
    if (negative.test(clause) || deferred.test(clause)) {
      // A prohibition later in the request must override an earlier command.
      for (const { index } of clause.matchAll(/\p{Script=Han}|\b[a-z]/gu)) {
        const impact = effect(clause.slice(index));
        if (impact) forbidden.add(impact);
      }
      continue;
    }
    // Only command positions identify an action goal. "Where is Send?", "look at
    // deleted photos" and "type Send" do not imply a send goal.
    for (const part of clause.split(/然后|接着|随后|并且|并|再|\b(?:and|then)\b/g)) {
      const verb = part.trim().replace(
        /^(?:请|帮我|替我|麻烦|给我|先|只|仅|点击|点按|点一下|点|按下|按|(?:please|kindly|tap|click|press|on|the)\s+)+/, '');
      if (/^(?:把|将|给|向|在).{0,60}(?:搜索|查找|输入|替换|改成|改为|填写|查阅|查看|检查|告诉)/.test(verb)) continue;
      const command = verb.replace(
        /^(?:把|将|给|向|在).{1,60}?(?=发送|发给|发(?:一?[条封]|一个消息|消息|短信|微信|邮件)|转发|发布|删除|删掉|移除|转账|付款|支付|下单|提交)/, '');
      if (/^(?:发送|购买|支付|付款|发布|删除|下单)(?:了吗|订单详情|的消息|的内容|的照片)/.test(command)) continue;
      // Clearing an editor grants no permission to delete a record.
      if (/^清空(?:当前)?(?:输入框|文本框|搜索框)(?:的?内容)?$|^清空输入内容$/.test(command)) continue;
      const impact = effect(command);
      // A request for a reply here does not identify an external recipient.
      // Keep this check on instructions only. A phone's Send button still writes.
      if (impact === 'send' && /(?:发送?|转发)给我(?:看看?|就好)?[吧呀啊]?$|\bsend\s+me\b/u.test(command)) continue;
      if (impact) requested.add(impact);
    }
  }
  return [...requested].filter(impact => !forbidden.has(impact));
}

function identifier(node: Control) {
  const id = node.id.split('/').at(-1)!;
  return normalize(id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.:-]+/g, ' '))
    .replace(/^(?:(?:btn|button|action|menu|icon|iv|tv|fab|chat|chatting|msg|message) )+/, '');
}

const search = /^(?:搜索|查询|search)(?:[, ]*\s*(?:按钮|button))?$/;
const mutating = /^(?:保存|更改|修改|修改密码|编辑|关注|点赞|收藏|同意|授权|开启|启用|停用|禁用|清除|重置|加入购物车|添加|订阅|安装|save\b|edit\b|follow\b|like\b|accept\b|allow\b|enable\b|disable\b|reset\b|add\b|subscribe\b|install\b)/;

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

export class ActionIntent {
  readonly readOnly: boolean;
  readonly observeOnly: boolean;
  readonly hasForbiddenWrites: boolean;
  readonly requested: readonly Impact[];
  readonly forbidInput: boolean;

  constructor(request: string) {
    const text = instruction(request);
    this.observeOnly = observeOnly.test(text);
    this.readOnly = this.observeOnly || readOnly.test(text);
    this.forbidInput = this.readOnly || noInput.test(text);
    const draftOnly = draft.test(text);
    this.requested = this.readOnly || draftOnly ? [] : requestedEffects(text);
    this.hasForbiddenWrites = this.forbidInput || draftOnly || negative.test(text) || deferred.test(text) ||
      /草稿|起草|草拟|\bdraft\b/.test(text);
  }
}
