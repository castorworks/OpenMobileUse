import type { GuideDocument } from './index.js';

type Metadata = Pick<GuideDocument, 'name' | 'keywords' | 'description'>;

function normalized(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '').trim();
}

const generic = new Set([
  '打开', '查看', '检查', '切换', '进入', '使用', '手机', '当前', '页面', '应用', '操作', '技能', '帮我', '一下',
  'open', 'check', 'find', 'show', 'use', 'with', 'app', 'the', 'and', 'for', 'from', 'phone', 'my', 'please',
]);

// Match whole Latin words. Overlapping Han pairs still work when a person's
// name or another variable occurs in the middle of the request.
function terms(value: string) {
  const matches = value.matchAll(/(?=(\p{Script=Han}{2}))|([^\s\p{Script=Han}]+)/gu);
  const result = new Set<string>();
  for (const match of matches) {
    const word = match[1] ?? match[2];
    if (word.length > 1 && !generic.has(word) && /\p{L}/u.test(word)) result.add(word);
  }
  return result;
}

function contains(text: string, phrase: string) {
  const left = /^\p{Script=Han}/u.test(phrase) ? '' : ' ';
  const right = /\p{Script=Han}$/u.test(phrase) ? '' : ' ';
  return (' ' + text + ' ').includes(left + phrase + right);
}

// A weak match or a tie is not sufficient to send private guide text to a
// model. Users can always pin a specific revision in the composer.
export function matchGuide<T extends Metadata>(entries: T[], request: string): T | undefined {
  const query = normalized(request);
  if (!query) return;
  // Do not turn "打开微信" into the two independent signals "开微" and
  // "微信". The app alone cannot distinguish contacts from payments.
  const topics = terms(query.replace(/打开|查看|检查|切换|进入|使用|帮我|请帮|一下|页面|应用/gu, ' '));
  let best: T | undefined, highest = 0;
  for (const item of entries) {
    const name = normalized(item.name);
    const phrases = [name, ...item.keywords.map(normalized)];
    const description = normalized(item.description);
    let score = name === query ? 1000 : 0;
    for (const phrase of phrases) {
      if (!terms(phrase).size || !contains(query, phrase)) continue;
      score = Math.max(score, (phrase === query ? 800 : 500) + phrase.length);
    }
    if (!score) {
      const hits = [...topics].filter(word => phrases.some(p => contains(p, word)) || contains(description, word));
      if (hits.length >= 2)
        score = Math.min(400, hits.length + hits.filter(word => contains(name, word)).length);
    }
    if (score > highest) { highest = score; best = item; }
    else if (score === highest) best = undefined;
  }
  return best;
}
