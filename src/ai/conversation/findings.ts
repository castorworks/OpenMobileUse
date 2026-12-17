import type { Control, Selector, View } from '../../devices/types.js';
import { matchingControls, uniqueSelector } from '../../execution/step-model.js';

type Item = { title: string; author?: string; likes?: number };
type Criteria = { required: number; author: boolean; supported: boolean; minimum?: number };
export type SavedFindings = { app: string; items: Item[] };
export type FindingResult = {
  issue?: 'item_title' | 'item_order' | 'item_source' | 'item_detail' | 'review_body' | 'item_limit' | 'item_duplicate' | 'item_stale';
  outcome: 'observed' | 'STALE_OBSERVATION' | 'DUPLICATE_FINDING' | 'FINDING_UNVERIFIED';
  checks: { node: Control; selector: Selector }[];
  finding?: string;
};

export function amount(value: string) {
  const raw = value.trim().toLowerCase().replaceAll('两', '二');
  const units: Record<string, number> = { k: 1000, m: 1_000_000, 万: 10_000, 千: 1000 };
  const unit = units[raw.slice(-1)];
  const text = unit ? raw.slice(0, -1) : raw;
  const zh = /^([一二三四五六七八九]?)(十?)([一二三四五六七八九]?)$/.exec(text);
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s);
  let n;
  if (zh && text && !(zh[1] && zh[3] && !zh[2]))
    n = zh[2] ? (digit(zh[1]) || 1) * 10 + digit(zh[3]) : digit(zh[1]);
  else if (/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text))
    n = Number(text.replaceAll(',', ''));
  if (n === undefined) return;
  const count = n * (unit ?? 1);
  if (Number.isSafeInteger(count)) return count;
}

// Parse only explicit collection requests. Unknown qualifiers (comments,
// recency, etc.) keep the goal open instead of silently weakening its filter.
function criteria(part: string, request: string): Criteria | undefined {
  const clause = part.normalize('NFKC').toLowerCase();
  const command = /^(?:找出|找到|查找|寻找|收集|整理|记录|筛选出?|列出|浏览|找|(?:collect|find|list|identify|record|browse)\s+)/.exec(clause);
  if (!command) return;
  const body = clause.slice(command[0].length).trim();
  const number = /(?:^|[^\d])(\d+|[一二两三四五六七八九十]{1,3})\s*(?:个|条|部)|\b(\d+)\s+(?:(?:distinct|different|unique)\s+)?(?:videos?|posts?|clips?)\b/.exec(body);
  if (!number || !/(?:视频|作品|笔记|帖子|\b(?:videos?|posts?|clips?)\b)/.test(body)) return;
  const required = amount(number[1] ?? number[2]);
  if (!required || required < 2) return;
  const likes = /(?:点赞数?|获赞数?|赞数?)\s*(超过|多于|大于|至少|不少于|不低于|>=|>|≥|过)\s*([\d.一二两三四五六七八九十]+[万千k]?)|(?:with\s+)?(over|more than|at least|>=|>|≥)\s*([\d.,]+[km]?)\s+likes?\b/.exec(body);
  let minimum: number | undefined;
  if (likes) {
    const threshold = amount(likes[2] ?? likes[4]);
    if (threshold !== undefined)
      minimum = threshold + (/^(?:超过|多于|大于|过|>|over|more than)$/.test(likes[1] ?? likes[3]) ? 1 : 0);
  }
  const rest = (likes ? body.replace(likes[0], '') : body)
    .replace(/(?:\d+|[一二两三四五六七八九十]{1,3})\s*(?:个|条|部)|\b\d+\b/, '')
    .replace(/不同|不重复|视频|作品|笔记|帖子|的|\b(?:different|distinct|unique|videos?|posts?|clips?)\b|\s/g, '');
  return { required, minimum, author: /作者|博主|创作者|\b(?:authors?|creators?)\b/i.test(request),
    supported: !rest && (!likes || minimum !== undefined) };
}

const id = (node: Control) => node.id.split('/').at(-1)!.replace(/[-_]/g, '').toLowerCase();
const label = (node: Control) => node.labels[0]?.trim();
const isTitle = (node: Control) => /^(?:desc|caption|(?:video|media|post|result|item)?title|video(?:caption|description))$/.test(id(node))
  && !(id(node) === 'title' && label(node)?.startsWith('@'));
const isAuthor = (node: Control) => /^(?:author|username|creator|nickname|authorname)$/.test(id(node)) ||
  (id(node) === 'title' && label(node)?.startsWith('@'));
const isLikes = (node: Control) => /^(?:likes?|digg)(?:count|num)?$/.test(id(node));
const validText = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 140 &&
  !!s.trim() && !/[\x00-\x1f\x7f]/.test(s);
const validTitle = (s: unknown): s is string => validText(s) && !/^\d+:[\d:/\s.]+$/.test(s);
export const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}]/gu, '');
function sameItem(a: Item, b: Item) {
  return normalized(a.title) === normalized(b.title) &&
    (!a.author || !b.author || normalized(a.author).replace(/^@/, '') === normalized(b.author).replace(/^@/, ''));
}

function likeCount(node: Control) {
  return amount(label(node).normalize('NFKC')
    .replace(/^(?:已?点赞|获赞|赞|likes?)\s*[:,]?\s*/i, '').replace(/\s*(?:赞|次点赞|likes?)$/i, ''));
}

// Associate evidence by the native card, not by visual proximity. When the
// platform exposes only a single detail page, every required field must be
// unique in that page. Never combine evidence from different list rows.
export function sameCard(a: Control, b: Control) {
  if (!a.card || !b.card) return a.card === b.card;
  // The ancestor XPath may have a different depth for each child. The
  // native card marker and owner bounds are shared by the entire row.
  const x = a.card.bounds, y = b.card.bounds;
  return a.card.label === b.card.label && x.x === y.x && x.y === y.y && x.width === y.width && x.height === y.height;
}

function evidence(view: View, title: Control, filter: Criteria) {
  if (!isTitle(title) || !validTitle(label(title)) || !filter.supported) return;
  if (!title.card && view.controls.some(c => c.card ||
    /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/.test(c.role))) return;
  const group = view.controls.filter(node => !node.editable && !node.secret && sameCard(node, title));
  if (!group.includes(title) || group.filter(isTitle).length !== 1) return;
  const authors = group.filter(isAuthor);
  if (authors.length > 1 || (filter.author && !authors.length)) return;
  const author = authors[0] && label(authors[0]);
  if (authors.length && !validText(author)) return;
  const nodes = [title, ...authors];
  const item: Item = { title: label(title), author };
  if (filter.minimum !== undefined) {
    const counts = group.filter(isLikes);
    if (counts.length !== 1 || !validText(label(counts[0]))) return;
    item.likes = likeCount(counts[0]);
    if (item.likes === undefined || item.likes < filter.minimum) return;
    nodes.push(counts[0]);
  }
  const checks: FindingResult['checks'] = [];
  for (const node of nodes) {
    const selector = uniqueSelector(view, node);
    if (!selector) return;
    checks.push({ node, selector });
  }
  return { item, checks };
}

export class FindingList {
  private app = '';
  private readonly items: Item[] = [];

  static from(part: string, request: string, zh: boolean) {
    const filter = criteria(part, request);
    if (filter) return new FindingList(filter, zh);
  }
  private constructor(private readonly filter: Criteria, private readonly zh: boolean) {}

  get count() { return { collected: this.items.length, required: this.filter.required }; }
  get done() { return this.items.length === this.filter.required; }
  get lines() {
    return this.items.map(({ title, author, likes }, i) =>
      [String(i + 1) + '. ' + title, author, likes === undefined ? undefined : likes + (this.zh ? ' 赞' : ' likes')]
        .filter(Boolean).join(' · '));
  }

  bind(app: string) { this.app ||= app; }
  snapshot(): SavedFindings { return { app: this.app, items: this.items.map(item => ({ ...item })) }; }
  restore(saved?: SavedFindings) {
    if (!saved || !validText(saved.app) || !Array.isArray(saved.items) || !this.filter.supported) return;
    const restored: Item[] = [];
    for (const item of saved.items) {
      if (restored.length >= this.filter.required || !validTitle(item?.title) ||
        ((this.filter.author || item.author !== undefined) && !validText(item.author)) ||
        (this.filter.minimum !== undefined && (item.likes === undefined ||
          !Number.isSafeInteger(item.likes) || item.likes < this.filter.minimum)) ||
        restored.some(other => sameItem(other, item))) return;
      restored.push({ title: item.title, author: item.author, likes: this.filter.minimum === undefined ? undefined : item.likes });
    }
    this.app = saved.app;
    this.items.push(...restored);
  }

  targets(view: View, targets: ReadonlyMap<string, { node: Control }>) {
    if (this.done || (this.app && this.app !== view.app)) return [];
    const refs: string[] = [];
    for (const [ref, { node }] of targets) {
      const entry = evidence(view, node, this.filter);
      if (entry && !this.items.some(item => sameItem(item, entry.item))) refs.push(ref);
    }
    return refs;
  }

  save(view: View, title: Control, fresh: View): FindingResult {
    const before = evidence(view, title, this.filter);
    if (!before || (this.app && this.app !== view.app)) return { outcome: 'FINDING_UNVERIFIED', checks: [] };
    if (this.items.some(item => sameItem(item, before.item))) return { outcome: 'DUPLICATE_FINDING', checks: [] };
    if (this.done) return { outcome: 'FINDING_UNVERIFIED', checks: [] };
    const matches = matchingControls(fresh, before.checks[0].selector);
    const after = matches.length === 1 && evidence(fresh, matches[0], this.filter);
    if (!after || view.app !== fresh.app || view.window !== fresh.window || view.rotation !== fresh.rotation ||
      view.width !== fresh.width || view.height !== fresh.height || JSON.stringify(after.item) !== JSON.stringify(before.item))
      return { outcome: 'STALE_OBSERVATION', checks: [] };
    this.bind(view.app);
    this.items.push(after.item);
    return { outcome: 'observed', finding: this.lines.at(-1), checks: after.checks };
  }
}
