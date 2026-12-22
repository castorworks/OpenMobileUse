import { amount } from './findings.js';

// Internal, grounded task data. Never parse app or query as commands.
export type RankedSearch = { app: string; query: string; limit: number; format?: 'json' | 'text' };

// A required field is satisfied only by a matching value, never by the
// presence of another detail (or an unfilled label such as “价格”).
const fields = [
  ['rating', /评分|星级|\bratings?\b/, /^(?:[0-9](?:\.\d{1,2})?|10)(?:\s*(?:分|星|★|\/\s*(?:5|10)|stars?))?$|(?:评分|星级|rating)\D{0,5}\d/i],
  ['price', /价格|价钱|房价|售价|单价|人均|\b(?:prices?|costs?)\b/, /[¥￥$€£]\s*\d|\d\s*(?:元|块|\/人|USD|CNY|RMB)|(?:人均|价格|单价|房价|price)\D{0,5}\d/i],
  ['address', /地址|位置|地点|\b(?:address(?:es)?|locations?)\b/, /(?:地址|位置|地点|address|location)\s*[:：]?\s*[\p{L}\d]|[\p{L}\d](?:市|区|县|镇|村|道|路|街|巷|里|广场|大厦)|\b(?:street|st|road|rd|ave|avenue)\b/iu],
  ['distance', /距离|\bdistances?\b/, /\d\s*(?:公里|千米|米|英里|(?:km|m|miles?)\b)/i],
  ['hours', /营业时间|开放时间|\bhours\b/, /(?:[01]?\d|2[0-3])[:：]\d\d|24\s*(?:小时|hours)|全天营业/i],
  ['salary', /薪资|工资|薪酬|月薪|年薪|\b(?:salary|salaries|pay)\b/, /\d\s*(?:[kKwW千万元]|美元|薪)|[¥￥$€£]\s*\d|面议/],
  ['company', /公司|雇主|\b(?:company|companies|employers?)\b/, /公司|集团|科技|企业|(?:company|employer)\s*[:：]|\b(?:ltd|inc|corp)\b/i],
  ['reviewCount', /(?:评价|评论|点评)(?:数|量)|\b(?:(?:review|comment) counts?|number of (?:comments|reviews))\b/, /\d[\d.,万千k+]*\s*(?:条|人评价|评论|评价|点评|comments?|reviews?)|(?:评价|评论|点评|reviews?|comments?)\D{0,5}\d/i],
] as const;
type Field = typeof fields[number][0];
export function requestsItemFields(text: string) {
  return fields.some(([, label]) => label.test(text)) || /评论|评价|评语|详情|资料|\b(?:reviews?|comments?|details?)\b/.test(text);
}
export type Criteria = {
  required: number; needsDetails: boolean; reviewsPerItem: number; fields: Field[]; requirePrefix: boolean;
  allowAutomaticRows: boolean; jsonNames: boolean;
};

export function missingDetails(criteria: Criteria, details: string[]): string[] {
  if (!criteria.needsDetails) return [];
  if (!criteria.fields.length) return details.length ? [] : ['details'];
  return fields.flatMap(([key, , value]) => criteria.fields.includes(key) &&
    !details.some(s => value.test(s.normalize('NFKC'))) ? [key] : []);
}

const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const quantity = (s: string) => s === '一百' ? 100 : amount(s) ?? words.indexOf(s);
const entities = /^(?:店铺|店家|商铺|商家|商户|门店|餐厅|餐馆|饭店|酒店|宾馆|民宿|店|商品|产品|物品|图书|书籍|景点|景区|房源|(?:招聘)?(?:岗位|职位)|(?:搜索)?结果|条目|(?:stores?|shops?|merchants?|restaurants?|hotels?|products?|items?|books?|listings?|places?|results?|jobs?|positions?|job postings?)\b)/;
const jsonOutput = /^(?:(?:只|仅)?(?:返回|输出)\s*(?:由这?\s*\d+\s*个(?:店名|名称)组成的\s*)?(?:一个\s*)?json\s*(?:字符串\s*)?(?:数组|列表)|(?:return|output)\s+(?:only\s+)?(?:a\s+)?json\s+array)$/i;
const clean = (part: string) => part.normalize('NFKC').toLowerCase().trim();

// Automatic navigation requires a narrower grammar than goal detection.
// Account for the entire request, including any prefix the goal parser has
// removed. An unrecognized modifier or follow-up stays with the planner.
function plainRead(request: string, clause: string, start: number, noun: string, output: string[]) {
  const full = clean(request).replace(/[.,;!?。]+$/, '').trim();
  const at = full.lastIndexOf(clause);
  if (at < 0 || full.slice(at + clause.length).split(/[,;。\n]/u).map(clean).filter(Boolean).join('\n') !== output.join('\n') ||
      !output.every(s => jsonOutput.test(s))) return false;
  const before = full.slice(0, at);
  if (/不(?:要|能|许|准|需|用|得|可|点|进|打开)|无需|无须|禁止|避免|别|勿|只|仅|限制|必须|点击|点开|滑动|滚动|跳过|筛选|排除|排序|发送|导出|保存|购买|下单|收藏|关注|点赞|分享|登录|退出|返回|\b(?:not|don't|never|avoid|without|only|tap|click|swipe|scroll|filter|skip|share|send|save|buy|return)\b/.test(before + clause)) return false;
  const prefix = before.split(/[,;。\n]|然后|接着|随后|并且?|\b(?:then|and)\b/)
    .map(s => s.trim().replace(/^(?:(?:麻烦|请|帮我|先|再|please\b)\s*)+/, '')).filter(Boolean);
  if (prefix.length === 2 && /^(?:打开|启动|open\s+|launch\s+)[\p{L}\p{N}._ -]{1,48}$/u.test(prefix[0])) prefix.shift();
  if (prefix.length && (prefix.length !== 1 ||
      !/^(?:在[\p{L}\p{N}._-]{1,30})?(?:搜索(?:一下)?|搜一下|搜|search\s+(?:for\s+)?)[\p{L}\p{N}._ 「」“”"'-]{1,80}$/u.test(prefix[0]))) return false;
  const command = clause.slice(0, start).trim();
  if (!/^(?:把|将|提取|摘录|收集|采集|整理|记录|列出|获取|查看|查找|找到?|(?:extract|list|collect|show|find|record)(?:\s+the)?)?$/.test(command)) return false;
  const fields = noun.replace(entities, '');
  return !fields.replace(/店铺名称|店铺名字|店名|名称|名字|标题|信息|资料|详情|价格|人均|地址|评分|距离|营业时间|评论|评价|点评|评语|正文|以及|和|及|与|的|提取|收集|整理|列出|出来|[、\s]|\b(?:and|with|their|names?|titles?|information|details?|prices?|ratings?|addresses|comments?|reviews?)\b/g, '');
}

// Recognize explicit ranked collections even for an unfamiliar noun, e.g.
// “前五家诊所的地址和评论”. A bare number without an entity is ambiguous.
export function itemCriteria(parts: string[], request?: string): Criteria | undefined {
  const clause = clean(parts[0]);
  if (!/^(?:把|将|(?:排名)?前|提取|摘录|收集|采集|整理|记录|列出|查找|找到?|查看|获取|汇总|总结|对比|比较|(?:top|first|collect|find|list|extract|record|compare|show|summarize)\b)/.test(clause)) return;
  if (/[「『“"]|(?:视频|作品|笔记|帖子|\b(?:videos?|posts?|clips?)\b)/.test(clause)) return;
  // Prefer the explicit rank over a separate per-item count, which can
  // precede it in “two reviews for each of the first five products”.
  const numbers = [...clause.matchAll(/(前\s*|\b(?:top|first)\s+)?(\d+|[一二两三四五六七八九十]{1,3}|\b(?:two|three|four|five|six|seven|eight|nine|ten)\b)\s*(个|家|件|款|间|条|本|项|处|名)?\s*(?:的|不同的?|(?:different|distinct|unique)\s+)?/g)];
  const count = numbers.find(m => m[1]) ?? numbers[0];
  if (!count) return;
  const required = quantity(count[2]);
  const noun = clause.slice(count.index + count[0].length).trim();
  if (required < 2 || /^(?:分钟|小时|天|年|秒|次|步|(?:minutes?|hours?|seconds?|steps?)\b)/.test(noun) ||
      ((!count[3] || count[3] === '条') && /^(?:评论|评价|点评|(?:reviews?|comments?)\b)/.test(noun))) return;

  // A follow-up can specify fields or per-item quotas. Never treat app
  // names in navigation, or a later search, as extra collection fields.
  const next = parts.findIndex((part, i) => i > 0 &&
    /^(?:返回|回到?|打开|启动|进入|退出|关闭|切换|搜|点击|点开|输入|发送|提交|(?:return|go|open|launch|exit|close|switch|search|tap|click|type|send|submit)\b)/i.test(part));
  const tail = parts.slice(0, next < 0 ? parts.length : next).join('，').normalize('NFKC').toLowerCase()
    .replace(/「[^」]*」|“[^”]*”|"[^"]*"|『[^』]*』|'[^']*'/g, '')
    .replace(/(?:不要|不用|无需|不需要|别|without\b)[^，。；,;\n]*/g, '');
  const keys = fields.flatMap(([name, label]) => label.test(tail) ? [name] : []);
  const needsDetails = !!keys.length || /信息|详情|资料|\b(?:info(?:rmation)?|details?)\b/.test(tail);
  const reviews = /(?:评论|评价|评语)(?!数|量)|\b(?:comments?|reviews?)\b(?! counts?)/.test(
    tail.replace(/\bnumber of (?:comments|reviews)\b/g, '')) ||
    /点评(?=$|[\s,、。和及与]|内容|正文|提取|摘录|整理)/.test(tail.slice(count.index + count[0].length));
  const rankedUnit = !noun && count[1] && /^(?:家|件|间|款|本)$/.test(count[3]);
  if (!rankedUnit && !entities.test(noun) && !((count[1] || count[3]) &&
      (needsDetails || reviews || /名称|名字|\bnames?\b/.test(tail)))) return;
  const perItem = /(?:每(?:个|家|项|款)?|各)\s*(?:店铺?|商家|酒店|商品)?\s*(?:提取|收集|摘录|附上?|列出|取|给出)?\s*(?:至少)?\s*(\d+|[一二两三四五六七八九十]{1,3})\s*条(?:评论|评价|点评)|\b(\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:comments?|reviews?)\s+(?:for each|each|per\b)/.exec(tail);
  const reviewsPerItem = reviews ? perItem ? quantity(perItem[1] ?? perItem[2]) : 1 : 0;
  // An unqualified “first N” has a verifiable prefix. “N”, and “first N
  // matching a filter”, can legitimately skip earlier objects on the page.
  const filtered = /[<>≤≥]|超过|至少|高于|低于|以上|以下|以内|以外|筛选|排除|跳过|只要|只看|符合|必须|营业中|附近|包含|不含|带有|提供|满足|(?:\d|[一二三四五])星|\b(?:matching|under|over|above|below|at least|at most|only|except|exclude|skip|near|within|where|that|without|with (?:a|an|free))\b/
    .test(perItem ? tail.replace(perItem[0], '') : tail);
  const requirePrefix = !!count[1] && !filtered &&
    (entities.test(noun) || /^(?:$|名字|名称|信息|详情|评论|评价|点评|价格|评分|地址)/.test(noun));
  const output = parts.slice(1).map(clean);
  const allowAutomaticRows = !!request && requirePrefix && plainRead(request, clause, count.index, noun, output);
  return { required, needsDetails, reviewsPerItem, fields: keys, requirePrefix, allowAutomaticRows,
    jsonNames: !needsDetails && !reviewsPerItem && output.some(s => jsonOutput.test(s)) };
}
