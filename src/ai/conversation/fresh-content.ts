import type { SavedEvidence } from './evidence-notes.js';
import type { ExecutionTrace } from './task-verifier.js';

export type SubjectKind = 'title' | 'body' | 'author' | 'metadata';
const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const compact = (value: string) => normalized(value).replace(/\s+/gu, '');

// Restrict an explicitly requested single title only. A prefix in a
// comparison, exclusion or multi-record task cannot narrow other findings.
export function requestedTitlePrefix(request: string) {
  if (!/save_finding/iu.test(request) ||
      !/保存(?:这|该|此|这[一1])条|保存这一条|\bsave (?:only )?this (?:one|title)\b/iu.test(request) ||
      /不以|不要保存|排除|分别|多条|两条|instead of|except|exclude/iu.test(request)) return;
  const matches = [...request.matchAll(/以\s*[“「"]([^”」"\n]{2,64})[”」"]\s*开头的[^，。；\n]{0,8}标题|title (?:starting|beginning) with ["“]([^"”\n]{2,64})["”]/giu)];
  if (matches.length === 1) return compact(matches[0][1] || matches[0][2]) || undefined;
}

export function matchesTitlePrefix(text: string, prefix: string) {
  return compact(text).startsWith(prefix);
}
const timestamp = /(?:今天|昨天|前天|刚刚)(?:\s|$)|\d+\s*(?:分钟|小时|天)前|(?<!\d)\d{1,2}\s*:\s*\d{2}(?!\d)|\b(?:yesterday|today)\s+\d|\b\d+\s+\w+\s+ago\b/iu;
const counter = /^(?:(?:转发|粉丝|点赞|评论|阅读|浏览|收藏|播放|关注|喜欢)\s*[:·]?\s*)?[\d.,]+\s*[万亿千kmb+]*\s*(?:次|人|条)?\s*(?:转发|粉丝|点赞|评论|阅读|浏览|收藏|播放|关注|喜欢|赞|likes?|followers?|views?|comments?|shares?)?$/iu;
const decoration = /^(?:更多|转发|分享|点赞|评论|收藏|关注|已关注|推荐|综合|全部|搜索|展开全文|首页|发现|返回|more|share|like|follow|search|home)$/iu;

// Labels can be valid findings without identifying a post or its author.
// Only a dedicated native field can establish an author's role. A long,
// readable excerpt may establish its own text, never authorship.
export function subjectKind(label: string, id = '', role = ''): SubjectKind | undefined {
  const value = normalized(label);
  const name = id.split('/').at(-1)!.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
  if (!/\p{L}/u.test(value) || counter.test(value) || decoration.test(value) ||
      /Button|Switch|CheckBox|Slider|Progress/i.test(role) ||
      // "view" is also an Android class suffix (contentTextView).
      // Numeric view counts are covered above; view_count and viewCount
      // still have a dedicated count token after camel case splitting.
      /(?:^|[._-])(?:time|timestamp|date|count|likes?|followers?|views|badge|button)(?:$|[._-])/.test(name))
    return 'metadata';
  const body = /(?:^|[._-])(?:body|content|caption|post_text|status_text|feed_text|article_text|main_text|mblog_text|description|desc)(?:$|[._-])/.test(name);
  const time = timestamp.exec(value);
  if (time && !body) {
    // A native card can append a timestamp after an entire post. Preserve
    // a substantial, complete sentence before it as body text only. A
    // name and a time on the same line still cannot establish an author.
    const opening = value.slice(0, time.index).split(/[。！？!?]|\.(?=\s|$)/u, 2);
    if (opening.length > 1 && ((opening[0].match(/\p{Script=Han}/gu)?.length ?? 0) >= 6 ||
        (opening[0].match(/\p{L}/gu)?.length ?? 0) >= 12)) return 'body';
    return 'metadata';
  }
  if (/(?:^|[._-])(?:author|creator|nickname|nick_name|user_name|username|screen_name|byline)(?:$|[._-])/.test(name))
    return 'author';
  if (body) return 'body';
  if (/(?:^|[._-])(?:title|headline)(?:$|[._-])/.test(name) || /Title|Heading/i.test(role)) return 'title';
  if ((value.match(/\p{Script=Han}/gu)?.length ?? 0) >= 6 || (value.match(/\p{L}/gu)?.length ?? 0) >= 12)
    return 'body';
}

// Only an explicit request to collect *new* text after scrolling needs this
// extra host check. Ordinary reading, comparison and gesture tasks keep their
// usual review, including tasks where the correct answer is "nothing changed".
export function needsFreshContent(request: string) {
  return /滑动|滚动|上滑|下滑|翻页|\b(?:swip|scroll)/iu.test(request) &&
    /新(?:出现|露出|显示|看到|可见)|\bnewly (?:visible|revealed|shown|appearing)\b/iu.test(request) &&
    /保存|摘录|采集|记录|列出|交付|save_(?:finding|item)|\b(?:save|collect|list|quote|record)\b/iu.test(request);
}

function delivered(answer: string, entry: SavedEvidence, kind: SubjectKind | undefined, offset: number,
  earlier: SavedEvidence[], requireAuthor: boolean, allowExcerpt: boolean) {
  const value = compact(entry.fields[0].value);
  if (kind === 'metadata' || !value || (requireAuthor && kind !== 'author')) return;
  const words = Array.from(value);
  const min = allowExcerpt && kind !== 'author'
    ? Math.min(words.length, /\p{Script=Han}/u.test(value) ? 4 : 10) : words.length;
  const prefix = words.slice(0, min).join('');
  // A shared prefix can occur earlier in another answer, or even inside
  // a different word. Keep looking for a qualifying quotation.
  for (let index = answer.indexOf(prefix, offset); index >= 0; index = answer.indexOf(prefix, index + 1)) {
    if (kind !== 'author' && /(?:作者(?:名|昵称)?|发布者|author|postedby)(?:是|为)?[:："'“「*_\x60]*$/iu.test(answer.slice(0, index)))
      continue;
    let length = 0;
    while (length < value.length && answer[index + length] === value[length]) length++;
    const excerpt = value.slice(0, length).replace(/[^\p{L}\p{N}]+$/gu, '');
    if (!excerpt || earlier.some(e => e.fields.some(field => compact(field.value).includes(excerpt)))) continue;
    return excerpt;
  }
}

// A field can be one word in a longer OCR label. Match whole words before
// removing whitespace so the second heading cannot supply the first answer.
function firstEnd(answer: string, output: string, label: string, requireFull: boolean) {
  const value = compact(label);
  const index = output.indexOf(value);
  if (index >= 0 && value) return index + value.length;
  if (requireFull) return;
  const words = new Set(normalized(label).split(/\s+/u).filter(part => /^[a-z]{3,}$/u.test(part)));
  if (!words.size) return;
  const text = normalized(answer);
  for (const match of text.matchAll(/\b[a-z]{3,}\b/gu)) {
    if (words.has(match[0])) return compact(text.slice(0, match.index! + match[0].length)).length;
  }
}

// Check citations against their actual action index and application. A
// model verdict, a label count, or an OCR fragment from a different screen
// is not a substitute for the saved content.
export function hasFreshCitation(request: string, answer: string, evidence: SavedEvidence[],
  trace: ExecutionTrace | undefined, cited: Set<string>, expected = 0) {
  const output = compact(answer);
  const needsFirst = /(?:保存|记录|摘录)[^。；\n]{0,16}(?:首屏|滑动前)|(?:save|record|quote).{0,24}first screen/iu.test(request);
  const allowExcerpt = /开头|片段|节选|短语|\b(?:excerpt|opening|snippet|prefix)\b/iu.test(request);
  const findingOnly = request.includes('save_finding') && !request.includes('save_item');
  const eligible = (e: SavedEvidence) => cited.has(e.id) &&
    (!findingOnly || !trace?.savedBy || trace.savedBy[e.id] === 'save_finding');
  const requireAuthor = /作者|发布者|\bauthor\b/iu.test(request) &&
    !/正文|开头|标题|短语|\b(?:excerpt|body|title|opening|snippet)\b/iu.test(request);
  // The reviewer counts delivered records across both pages. A request may
  // describe the first record by field ("save the plural, then swipe")
  // without saying "first screen". Only credit a cited earlier reading,
  // never an unrelated note carried in from a previous operation.
  const swipe = request.search(/(?:向[上下])?(?:滑动|滚动|上滑|下滑)|\b(?:swipe|scroll)\b/iu);
  const savesBefore = swipe > 0 && /保存|记录|摘录|save_finding|\b(?:save|record|quote)\b/iu.test(request.slice(0, swipe));
  const twoStages = needsFirst || (savesBefore && /(?:再|然后|随后|接着|另|不同|按顺序|前后|\bthen\b)/iu.test(request));
  const quotations = new Set<string>();
  for (const step of trace?.recent ?? []) {
    if (step.action !== 'swipe' || step.outcome !== 'dispatched') continue;
    const earlier = evidence.filter(e => e.app === step.app && e.afterAction !== undefined && e.afterAction < step.index);
    const first = earlier.filter(e => eligible(e) && trace?.subjectKinds?.[e.id] !== 'metadata');
    if (twoStages && !first.length) continue;
    const required = Math.max(1, expected - (twoStages ? 1 : 0));
    const starts = twoStages
      ? first.flatMap(e => {
        const end = firstEnd(answer, output, e.fields[0].value, needsFirst);
        return end === undefined ? [] : [end];
      }) : [0];
    if (!starts.length) continue;
    for (const e of evidence) {
      if (!eligible(e) || e.afterAction !== step.index || e.app !== step.app) continue;
      const field = e.fields[0];
      if (field.source === 'native') {
        if (!step.scroll?.newlyVisible?.includes(e.id)) continue;
      } else if (step.scroll || !earlier.length) continue;
      const kind = trace?.subjectKinds?.[e.id] ?? subjectKind(field.value);
      const quote = delivered(output, e, kind, Math.min(...starts), earlier, requireAuthor, allowExcerpt);
      if (quote) quotations.add(quote);
      if (quotations.size >= required) return true;
    }
  }
  return false;
}
