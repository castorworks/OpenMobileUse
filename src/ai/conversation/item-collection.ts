import type { Bounds, Control, View } from '../../devices/types.js';
import { matchingControls } from '../../execution/step-model.js';
import { layoutTree, type LayoutNode } from '../../perception/layout/native.js';
import { coveredLabels, dynamicId, itemSelector } from './collection-session.js';
import { normalized, sameCard, type FindingResult } from './findings.js';
import { itemCriteria, missingDetails, type Criteria } from './item-request.js';

export type CollectedItem = { title: string; details: string[]; reviews: string[] };
type Item = CollectedItem & { listedTitle?: string };
export type SavedItems = { kind: 'items'; app: string; items: Item[] };
const detailLimit = 8;
const reviewLimit = (criteria: Criteria) => Math.max(5, criteria.reviewsPerItem);

const text = (node: Control) => node.labels[0]?.trim().replace(/\s+/g, ' ') ?? '';
const valid = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max &&
  !!normalized(s) && !/[\x00-\x1f\x7f]/.test(s);
const generic = /^(?:首页|推荐|综合|销量|地址|人均|评分|距离|列表|全部|搜索|返回|详情|收藏|分享|更多|展开|收起|商家|店铺|商品|酒店|外卖|团购|推荐菜|去这里|导航|查看全部|全部评价|写评价|口味|服务|环境|价格|薪资|性价比|reviews?|comments?|details?|more|back|search|ratings?)$/i;
const reviewMetric = (s: string) => !normalized(s)
  .replace(/查看|全部|所有|用户|顾客|累计|共计|购后|真实|消费|买家|网友|商家|有图|带图|视频|追评|精选|最新|热门|更多|好评率|好评|差评|中评|评分|评论|评价|点评|评语|反馈|信息|数量|内容|列表|详情|标签|reviews?|comments?|ratings?|total|stars?|customers?|basedon|verified|over|all|[\p{N}\p{P}\p{S}共有条个人次星万千分数km]/gu, '');
export const titleText = (s: unknown): s is string => valid(s, 140) && /\p{L}/u.test(s) &&
  !generic.test(s) && !reviewMetric(s) && !/(?:…|\.{3})$|^[¥￥$€£]\s*\d/.test(s);
export function clippedTitle(title: string) {
  const trimmed = title.replace(/(?:…+|\.{3,})$/u, '').trimEnd();
  const brackets = trimmed.normalize('NFKC');
  return trimmed !== title || brackets.lastIndexOf('(') > brackets.lastIndexOf(')') ? trimmed : undefined;
}

export function completesTitle(listed: string, title: string) {
  const prefix = clippedTitle(listed);
  if (!prefix || clippedTitle(title) || !titleText(title)) return false;
  const candidate = normalized(title), start = normalized(prefix);
  return candidate.length > start.length && candidate.startsWith(start);
}

const matchesTitle = (item: Item, label: string) => normalized(item.title) === normalized(label) ||
  (!!item.listedTitle && normalized(item.listedTitle) === normalized(label));
const listedTitle = (item: Item) => item.listedTitle ?? item.title;
const detailText = (s: unknown): s is string => valid(s, 240) && !generic.test(s) &&
  (/\d/.test(s) || (/\p{L}/u.test(s) && !reviewMetric(s)));

// A review count, category, profile badge or date cannot serve as a review
// quotation, even when the app exposes it as ordinary or OCR text.
function reviewText(s: unknown): s is string {
  if (!valid(s, 600) || generic.test(s) || reviewMetric(s)) return false;
  // A line of several numeric scores can be longer than an actual review.
  if (!s.normalize('NFKC').replace(/[\p{L}]{1,8}\s*:?\s*\d+(?:\.\d+)?(?:分|星)?/gu, '')
    .replace(/[\s\p{P}\p{S}]/gu, '')) return false;
  if (/^(?:@|写评|去评|发布评|展开|收起|查看|商家回复|地址|距离|营业时间|人均|会员|用户\d|匿名用户|[¥￥$€£]\s*\d|(?:lv|vip)\.?\d|(?:read|see|show|view|write)\s+(?:all|more|reviews?))/i.test(s) ||
      /\d{4}[-年./]\d{1,2}[-月./]\d|\d+\s*(?:分钟前|小时前|天前|月前|年前)|(?:会员|达人|体验官|级用户|号楼?|\(\d+\))$/.test(s.normalize('NFKC'))) return false;
  const letters = s.match(/\p{L}/gu)?.length ?? 0;
  return letters >= 3 && (letters >= 8 || !/\d/.test(s));
}
export const titleId = (node: Control) => /^(?:(?:shop|store|merchant|hotel|restaurant|item|product|result|place|job|position)?(?:name|title))$/i
  .test(node.id.split('/').at(-1)!.replace(/[-_]/g, ''));
const reviewId = (node: Control) => /(?:review|comment)(?:body|content|text)?$/i.test(node.id.replace(/[-_]/g, ''));
const attributeId = (node: Control) => /(?:count|price|rating|score|author|username|nickname|badge|time|date|address|distance|sales|tag)$/i.test(node.id);
export function reviewBody(node: Control) {
  if (node.editable || node.secret || node.navigation || titleId(node) || attributeId(node) ||
      /(?:header|title)$/i.test(node.id)) return false;
  const s = text(node);
  if (!reviewText(s)) return false;
  // Dedicated body controls can contain very short reviews. Require prose
  // or an evaluative phrase for anonymous labels and OCR observations.
  if (reviewId(node)) return true;
  return /(?:很|非常|真的|特别|挺|太|超|真)[\p{L}]{1,4}|不错|喜欢|满意|好吃|鲜美|难吃|好喝|好用|不值|再来|推荐给|值得推荐|\b(?:excellent|great|delicious|amazing|loved?|good|terrible|perfect|recommend(?:ed)?)\b/iu.test(s) ||
    (s.length >= 6 && /[。！？，,!?.]|\s/.test(s)) || s.length >= 16;
}

// Native list rows work for Harmony and iOS even when identifiers are
// generated at runtime. Never associate a price or review by distance alone.
type Owner = { list: LayoutNode; row: LayoutNode };
function owner(root: LayoutNode, target: Control): Owner | undefined {
  const same = (node: LayoutNode) => {
    const a = node.box, b = target.bounds;
    return a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height &&
      (node.text.replace(/\s+/g, ' ') === text(target) || node.description === text(target));
  };
  function visit(node: LayoutNode, parent?: Owner): Owner | undefined {
    if (same(node)) return parent;
    for (const child of node.children) {
      const match = visit(child, node.kind === 'list' ? { list: node, row: child } : parent);
      if (match) return match;
    }
  }
  return visit(root);
}

function belongsTogether(view: View, title: Control | string, data: Control[], items: Item[], requireTitle = false) {
  const label = normalized(typeof title === 'string' ? title : text(title));
  const known = new Set(items.flatMap(item => [item.title, listedTitle(item)]).map(normalized));
  const hidden = coveredLabels(view);
  const visible = view.controls.filter(c => !hidden.has(c) && !c.secret && !c.editable);
  const other = visible.some(c => c !== title && titleText(text(c)) &&
    normalized(text(c)) !== label && (known.has(normalized(text(c))) || titleId(c)));
  if (data.some(node => {
    const value = normalized(text(node));
    return hidden.has(node) || (value !== label && (known.has(value) || (titleId(node) && titleText(text(node))))) ||
      (node.card && known.has(normalized(node.card.label)) && normalized(node.card.label) !== label);
  })) return false;
  const matches = visible.filter(c => normalized(text(c)) === label);
  // The navigation tracker alone can justify a detail page with its own
  // lists. A visible title by itself does not establish this association.
  const bound = typeof title === 'string';
  if (bound && (other || matches.length > 1)) return false;
  if (bound && !matches.length) return !requireTitle;
  const anchor = typeof title === 'string' ? matches[0] : title;
  if (hidden.has(anchor)) return false;
  if (!data.length) return true;
  if (anchor.card) return data.every(node => sameCard(anchor, node));
  if (data.some(node => node.card)) return false;
  let tree: LayoutNode | undefined;
  try { tree = layoutTree(view); }
  catch { return false; }
  const parent = tree && owner(tree, anchor);
  if (tree && parent) return data.every(node => owner(tree, node)?.row === parent.row);
  if (other || (tree && data.some(node => owner(tree, node)))) return false;
  return bound || !view.controls.some(c => /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/.test(c.role));
}

function distinct(values: string[]) {
  return new Set(values.map(normalized)).size === values.length;
}

function validItem(item: Item, criteria: Criteria, verifyFullNames: boolean) {
  return (titleText(item?.title) || (verifyFullNames && valid(item?.title, 140) && titleText(clippedTitle(item.title)))) &&
    (item.listedTitle === undefined || (verifyFullNames && valid(item.listedTitle, 140) && completesTitle(item.listedTitle, item.title))) &&
    Array.isArray(item.details) && Array.isArray(item.reviews) &&
    item.details.length <= detailLimit && item.reviews.length <= reviewLimit(criteria) &&
    item.details.every(detailText) && item.reviews.every(reviewText) &&
    distinct([item.title, ...item.details, ...item.reviews]);
}

// Android card selectors differ in the marker text even when the parent
// and title path are identical. Keep the path and discard just the literal.
const cardPath = (node: Control) => node.card?.ancestor?.replace(/\[@(?:text|content-desc|hint)=.*$/s, '');
export const byPosition = (a: Bounds, b: Bounds) => a.y - b.y || a.x - b.x;

// A tall cover can put the first caption below the next one. Use the card
// origins for both prefix checks and insertion, on each independent read.
function insertionIndex(view: View, title: Control, items: Item[], requirePrefix: boolean) {
  const checkPrefix = requirePrefix && titleId(title);
  if (!items.length && !checkPrefix) return 0;
  let tree: LayoutNode | undefined;
  try { tree = layoutTree(view); }
  catch { /* Flat observations can still carry Android card bounds. */ }
  const parent = tree && owner(tree, title);
  const path = cardPath(title);
  function compare(node: Control, peersOnly = false) {
    const other = parent && tree && owner(tree, node);
    if (parent && other && other.list === parent.list && other.row !== parent.row) {
      const id = parent.row.id;
      if (peersOnly && id && !dynamicId.test(id) && other.row.id !== id) return 0;
      if (other.row.box && parent.row.box) return byPosition(other.row.box, parent.row.box);
    } else if (!parent && path && title.card && node.card && cardPath(node) === path && !sameCard(node, title)) {
      return byPosition(node.card.bounds, title.card.bounds);
    } else if (peersOnly) return 0;
    return byPosition(node.bounds, title.bounds);
  }
  const hidden = coveredLabels(view);
  if (checkPrefix && (parent || path)) {
    const known = new Set([...items.flatMap(item => [item.title, listedTitle(item)]), text(title)].map(normalized));
    const missing = view.controls.some(node => {
      if (node.id !== title.id || node.role !== title.role || node.secret || node.editable ||
          hidden.has(node) || !titleText(text(node)) || known.has(normalized(text(node)))) return false;
      if (title.card?.label === text(title) && node.card && node.card.label !== text(node)) return false;
      const b = node.bounds;
      return b.x >= 0 && b.y >= 0 && b.x + b.width <= view.width && b.y + b.height <= view.height &&
        compare(node, true) < 0;
    });
    if (missing) return;
  }

  // Only siblings still visible can constrain insertion on overlapping pages.
  let lower = 0, upper = items.length;
  items.forEach((item, index) => {
    const siblings = view.controls.filter(c => !hidden.has(c) && !c.secret && !c.editable &&
      matchesTitle(item, text(c)));
    if (siblings.length !== 1) return;
    const order = compare(siblings[0]);
    if (order < 0) lower = Math.max(lower, index + 1);
    if (order > 0) upper = Math.min(upper, index);
  });
  return lower > upper ? -1 : upper;
}

type Issue = NonNullable<FindingResult['issue']>;
function reject(issue: Issue): FindingResult {
  const outcome = issue === 'item_stale' ? 'STALE_OBSERVATION' :
    issue === 'item_duplicate' ? 'DUPLICATE_FINDING' : 'FINDING_UNVERIFIED';
  return { outcome, issue, checks: [] };
}

// Only run this after validating ownership of ALL supplied refs. A full
// details list or a review tab label must not discard an independent body.
// The recorder gets checks for the fields that actually enter the report.
function additions(view: View, item: Item, details: Control[], reviews: Control[], criteria: Criteria) {
  const seen = new Set([item.title, ...item.details, ...item.reviews].map(normalized));
  let full = false, badDetail = false, badReview = false;
  function take(nodes: Control[], space: number, review: boolean) {
    const selected: Control[] = [];
    for (const node of nodes) {
      const key = normalized(text(node));
      if (seen.has(key)) continue;
      const valid = review ? reviewBody(node) : !reviewId(node) && detailText(text(node));
      if (!valid || !itemSelector(view, node)) {
        if (review) badReview = true;
        else badDetail = true;
        continue;
      }
      if (selected.length >= space) { full = true; continue; }
      seen.add(key);
      selected.push(node);
    }
    return selected;
  }
  const bodies = take(reviews, reviewLimit(criteria) - item.reviews.length, true);
  const attributes = take(details, detailLimit - item.details.length, false);
  const issue: Issue = badReview ? 'review_body' : badDetail ? 'item_detail' : full ? 'item_limit' : 'item_duplicate';
  return { details: attributes, reviews: bodies, issue };
}

export class ItemCollection {
  private app = '';
  private readonly items: Item[] = [];

  static from(parts: string[], zh: boolean, request?: string) {
    const filter = itemCriteria(parts, request);
    if (filter) return new ItemCollection(filter, zh);
  }
  static rankedTitles(required: number, zh: boolean, jsonNames: boolean) {
    return new ItemCollection({
      required, needsDetails: false, reviewsPerItem: 0, fields: [], requirePrefix: true,
      allowAutomaticRows: true, jsonNames,
    }, zh);
  }
  private constructor(private readonly filter: Criteria, private readonly zh: boolean) {}

  get allowAutomaticRows() { return this.filter.allowAutomaticRows; }
  get jsonNames() { return this.filter.jsonNames; }
  get sourceApp() { return this.app; }
  private get verifyFullNames() {
    return !this.filter.needsDetails && !this.filter.reviewsPerItem;
  }
  get resultItems(): CollectedItem[] {
    return this.items.map(({ title, details, reviews }) => ({ title, details: details.slice(), reviews: reviews.slice() }));
  }

  get verifiedPrefix() {
    const pending = this.items.findIndex(item => this.missing(item).length);
    return pending < 0 ? this.resultItems : this.resultItems.slice(0, pending);
  }

  private missing(item: Item) {
    const missing = missingDetails(this.filter, item.details);
    if (this.verifyFullNames && clippedTitle(item.title)) missing.push('title');
    if (item.reviews.length < this.filter.reviewsPerItem) missing.push('reviews');
    return missing;
  }
  get progress() {
    return {
      required: this.filter.required, fields: this.filter.fields.slice(), needsDetails: this.filter.needsDetails,
      reviewsPerItem: this.filter.reviewsPerItem, needsReviews: this.filter.reviewsPerItem > 0,
      items: this.items.map(item => ({
        title: item.title, ...(item.listedTitle && { listedTitle: item.listedTitle }),
        details: item.details.length, reviews: item.reviews.length, missing: this.missing(item),
      })),
    };
  }
  get count() {
    return { collected: this.items.filter(item => !this.missing(item).length).length, required: this.filter.required };
  }
  get done() { return this.count.collected === this.filter.required; }
  get lines() {
    return this.items.map((item, i) => {
      const missing = this.missing(item);
      return [String(i + 1) + '. ' + item.title, ...item.details,
        ...item.reviews.map(s => this.zh ? '评论「' + s + '」' : 'Review “' + s + '”'),
        ...(missing.includes('title') ? [this.zh ? '待核实全名' : 'Full name pending'] : []),
        ...(missing.some(field => field !== 'title' && field !== 'reviews') ? [this.zh ? '待补信息' : 'Details pending'] : []),
        ...(missing.includes('reviews') ? [this.zh ? '待补评论' : 'Reviews pending'] : []),
      ].join(' · ');
    });
  }

  bind(app: string) { this.app ||= app; }
  snapshot(): SavedItems { return { kind: 'items', app: this.app, items: structuredClone(this.items) }; }
  restore(saved: SavedItems) {
    if (!valid(saved.app, 200) || !Array.isArray(saved.items) || saved.items.length > this.filter.required ||
        !saved.items.every(item => validItem(item, this.filter, this.verifyFullNames)) || !distinct(saved.items.map(item => item.title)) ||
        !distinct(saved.items.map(listedTitle))) return false;
    this.app = saved.app;
    for (const { title, listedTitle, details, reviews } of saved.items)
      this.items.push({ title, ...(listedTitle && { listedTitle }), details: details.slice(), reviews: reviews.slice() });
    return true;
  }

  completeTitle(view: View, listed: string, node: Control, fresh: View): FindingResult {
    const index = this.items.findIndex(item => item.title === listed);
    const title = text(node);
    if (!this.verifyFullNames || index < 0 || !view.controls.includes(node) || node.editable || node.secret ||
        !completesTitle(listed, title) || this.items.some(item => matchesTitle(item, title)))
      return reject('item_title');
    if (view.app !== this.app || fresh.app !== view.app || view.window !== fresh.window ||
        view.windowIdentity !== fresh.windowIdentity || view.width !== fresh.width || view.height !== fresh.height ||
        view.rotation !== fresh.rotation) return reject('item_stale');
    const selector = itemSelector(view, node);
    const hits = selector && matchingControls(fresh, selector);
    if (!selector || !hits || hits.length !== 1 || hits[0].editable || hits[0].secret || text(hits[0]) !== title)
      return reject('item_stale');
    this.items[index] = { ...this.items[index], title, listedTitle: listed };
    return { outcome: 'observed', finding: this.lines[index], checks: [{ selector, node: hits[0] }] };
  }

  save(view: View, title: Control | string, details: Control[], reviews: Control[], fresh: View): FindingResult {
    const name = typeof title === 'string' ? title : text(title);
    const index = this.items.findIndex(item => matchesTitle(item, name));
    const current = this.items[index];
    if (!valid(view.app, 200) || (this.app && view.app !== this.app)) return reject('item_source');
    if (!(titleText(name) || (this.verifyFullNames && valid(name, 140) && titleText(clippedTitle(name)))) ||
        (typeof title === 'string' ? !current : attributeId(title) || reviewId(title)))
      return reject('item_title');
    if (this.done || (!current && this.items.length >= this.filter.required)) return reject('item_limit');
    const fields = [...details, ...reviews];
    const supplied = typeof title === 'string' ? fields : [title, ...fields];
    if (new Set(supplied).size !== supplied.length || view.controls.some(n => n.secret) ||
        supplied.some(n => !view.controls.includes(n) || n.editable || n.secret || !text(n)) ||
        !belongsTogether(view, title, fields, this.items)) return reject('item_source');
    if (reviews.length && !this.filter.reviewsPerItem) return reject('review_body');
    const needsPrefix = !current && this.filter.requirePrefix;
    const position = !current && typeof title !== 'string'
      ? insertionIndex(view, title, this.items, needsPrefix) : index;
    if (position === undefined) return reject('item_order');
    if (view.app !== fresh.app || view.window !== fresh.window || view.width !== fresh.width ||
        view.height !== fresh.height || view.rotation !== fresh.rotation || fresh.controls.some(n => n.secret))
      return reject('item_stale');
    const prior = current ?? { title: name, details: [], reviews: [] };
    const added = additions(view, prior, details, reviews, this.filter);
    if ((current || fields.length) && !added.details.length && !added.reviews.length) return reject(added.issue);
    const nodes = [...added.details, ...added.reviews];
    if (typeof title !== 'string') nodes.unshift(title);
    const checks: FindingResult['checks'] = [];
    for (const node of nodes) {
      const selector = itemSelector(view, node);
      if (!selector) return reject(node === title ? 'item_title' : added.reviews.includes(node) ? 'review_body' : 'item_detail');
      const hits = matchingControls(fresh, selector);
      if (hits.length !== 1 || hits[0].editable || text(hits[0]) !== text(node)) return reject('item_stale');
      checks.push({ selector, node: hits[0] });
    }
    const latest = checks.map(check => check.node);
    const anchor = typeof title === 'string' ? title : latest.shift()!;
    const visibleTitle = typeof title === 'string' && view.controls.some(node => !node.secret && !node.editable &&
      normalized(text(node)) === normalized(title) && !coveredLabels(view).has(node));
    if (!latest.slice(added.details.length).every(reviewBody) ||
        !belongsTogether(fresh, anchor, latest, this.items, visibleTitle))
      return reject('item_stale');
    if (!current && (position < 0 || typeof anchor === 'string' ||
        insertionIndex(fresh, anchor, this.items, needsPrefix) !== position))
      return reject('item_stale');
    const item = { ...prior, details: prior.details.concat(added.details.map(text)),
      reviews: prior.reviews.concat(added.reviews.map(text)) };
    this.bind(view.app);
    this.items.splice(position, current ? 1 : 0, item);
    return { outcome: 'observed', finding: this.lines[position], checks };
  }
}
