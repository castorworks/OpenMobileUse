import type { Control, View } from '../../devices/types.js';
import { isWriteTarget } from '../../execution/intent.js';
import { matchingControls } from '../../execution/step-model.js';
import { searchField, submitButtons } from '../../features/search/verified-search.js';
import type { ConversationGoals } from './legacy-goals.js';
import { normalized, type FindingResult } from './findings.js';
import { collectionRows } from './collection-rows.js';
import { type CollectionSession, conflictingQuery, coveredLabels, itemSelector } from './collection-session.js';
import { completesTitle, reviewBody } from './item-collection.js';

type Collection = NonNullable<ConversationGoals['collectionProgress']>;
type Saved = (title: string, result: FindingResult, fresh: View) => Promise<void>;
const text = (c: Control) => c.labels[0]?.trim().replace(/\s+/g, ' ') ?? '';
const same = (a: string, b: string) => normalized(a) === normalized(b);
const matchesItem = (item: Collection['items'][number], label: string) =>
  same(item.title, label) || (!!item.listedTitle && same(item.listedTitle, label));

const searchBarId = /(?:^|[_-])search[_-]?(?:bar|box|entry|input|field|keyword)$/i;
const searchLabel = /^(?:搜索(?:框|栏)?|search(?: bar| box)?)(?:[，,]\s*(?:按钮|button))?$/i;

function namedEntry(view: View, c: Control) {
  const id = c.id.split('/').at(-1)!;
  return c.bounds.y < view.height / 4 && (searchBarId.test(id) ||
    /^(?:search|(?:tv|et|iv)[_-]?search)$/i.test(id) || c.labels.some(l => searchLabel.test(l.trim())));
}

// The accessibility tree can expose both a search bar and its trailing
// submit button as "Search". Only the body opens the editor. Tapping the
// button here could submit a rotating suggestion instead of the user's text.
export function searchEntry(view: View): Control | undefined {
  if (view.controls.some(c => c.secret)) return;
  const field = searchField(view);
  if (field?.focused || (!field && view.controls.some(c => c.editable))) return;
  const hidden = coveredLabels(view);
  const eligible = (c: Control) => c.enabled && !hidden.has(c) && !isWriteTarget(c);
  const entries = field ? [field] : view.controls.filter(c => namedEntry(view, c));
  if (entries.length === 1) return eligible(entries[0]) ? entries[0] : undefined;
  if (entries.length !== 2) return;
  const [bar, button] = entries.sort((a, b) => b.bounds.width - a.bounds.width);
  const outer = bar.bounds, inner = button.bounds;
  if (!eligible(bar) || !eligible(button) || !searchBarId.test(bar.id.split('/').at(-1)!) ||
      searchBarId.test(button.id.split('/').at(-1)!) ||
      !submitButtons(view, bar).includes(button)) return;
  if (inner.x > outer.x + outer.width / 2 && inner.x + inner.width <= outer.x + outer.width &&
      inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height) return bar;
}

function resultHeader(view: View, query: string) {
  const headers = view.controls.filter(n => !n.editable && !n.secret && n.bounds.y < view.height * 0.2 &&
    n.labels[0] === query);
  if (headers.length === 1 && !coveredLabels(view).has(headers[0])) return headers[0];
}

function results(view: View, query: string, collection: Collection) {
  const titlesOnly = !collection.needsDetails && !collection.needsReviews;
  const last = titlesOnly ? collection.items.at(-1) : undefined;
  return resultHeader(view, query) ? collectionRows(view, last?.listedTitle ?? last?.title, titlesOnly) : [];
}

// A new page must include a contiguous slice of the saved ranking. New
// titles can extend its tail, never fill a gap or reorder the saved prefix.
function continuesRanking(items: Collection['items'], rows: ReturnType<typeof results>) {
  if (!items.length) return true;
  if (!rows.length) return false;
  const offset = items.findIndex(item => matchesItem(item, text(rows[0].title)));
  return offset >= 0 && rows.every(({ title }, index) => offset + index < items.length
    ? matchesItem(items[offset + index], text(title)) : !items.some(item => matchesItem(item, text(title))));
}

function samePage(view: View, fresh: View) {
  return fresh.app === view.app && fresh.window === view.window && fresh.windowIdentity === view.windowIdentity &&
    fresh.width === view.width && fresh.height === view.height && fresh.rotation === view.rotation;
}

// Check both directions. A heading must identify exactly one saved row, and
// exactly one visible heading may identify a row. An already completed name
// can only match its saved full spelling, never a different branch.
function detailTitle(view: View, query: string, items: Collection['items']) {
  if (resultHeader(view, query) || view.controls.some(c => c.secret || (c.editable && c.focused)) ||
      conflictingQuery(view, query)) return;
  const hidden = coveredLabels(view);
  let match: { node: Control; listed: string; complete: boolean } | undefined;
  for (const node of view.controls) {
    if (!node.enabled || node.editable || hidden.has(node) || !/(?:TextView|StaticText)$|^Text$/.test(node.role) ||
        node.bounds.y < 0 || node.bounds.y >= view.height / 4) continue;
    const label = text(node);
    const [item, other] = items.filter(i => i.listedTitle ? same(i.title, label)
      : i.missing.includes('title') && completesTitle(i.title, label));
    if (!item) continue;
    if (match || other || isWriteTarget(node) || !itemSelector(view, node)) return;
    match = { node, listed: item.listedTitle ?? item.title, complete: !!item.listedTitle };
  }
  return match;
}

const date = /^(?:\d{2,4}[-/.年])?\d{1,2}[-/.月]\d{1,2}日?$|^(?:今天|昨天|前天|\d+\s*(?:分钟前|小时前|天前|月前|年前)|\d+\s+(?:hours?|days?|months?|years?) ago)$/i;

// Only called after entering a verified item's reviews. A date followed
// by prose can identify an anonymous native body. Do not collect an author,
// a second paragraph, an owner's reply or a promotion as another review.
export function reviewControls(view: View) {
  const hidden = coveredLabels(view);
  const controls = view.controls.filter(c => !c.secret && !c.editable && !hidden.has(c) &&
    /(?:TextView|StaticText)$|^Text$/.test(c.role) && text(c) && c.bounds.y >= 0 && c.bounds.y < view.height)
    .sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  let byline: Control | undefined;
  const bodies: Control[] = [];
  for (const c of controls) {
    const value = text(c);
    if (date.test(value)) { byline = c; continue; }
    if (/^(?:商家|店主|作者|官方|客服|平台)(?:回复|回应|答复)|^(?:reply from|owner response|advertisement)|^(?:广告|推广|猜你喜欢|相关推荐)/i.test(value)) {
      byline = undefined;
      continue;
    }
    const explicit = /(?:review|comment)(?:body|content|text)$/i.test(c.id.replace(/[-_]/g, ''));
    if (!explicit && !(byline && c.bounds.y > byline.bounds.y &&
      c.bounds.y - byline.bounds.y < view.height * 0.18 &&
      (value.match(/\p{L}/gu)?.length ?? 0) >= 14 && /[。！？，,!?.\s]/.test(value))) continue;
    byline = undefined;
    if (reviewBody(c) && itemSelector(view, c)) bodies.push(c);
  }
  return bodies.slice(0, 5);
}

// Read-only validation for legacy snapshots. The caller supplies the screen
// and any navigation evidence. This helper never chooses or issues a tool call.
export class CollectionRoute {
  private observedList = false;
  orderUnverified = false;

  async read(plan: ConversationGoals, session: CollectionSession, view: View,
    reread: () => Promise<View>, saved: Saved, selected?: Control): Promise<View> {
    const query = plan.completedSearch;
    const progress = plan.collectionProgress;
    if (!query || !progress) return view;
    const namesOnly = !progress.needsDetails && !progress.needsReviews;
    // On a live turn the model's tap identifies the row. A restored snapshot
    // has no live selector, so require a unique match in the original app.
    if (namesOnly && !resultHeader(view, query) && progress.items.length) {
      if ((this.observedList && (!selected || !session.opening(view))) ||
          plan.snapshot()?.findings?.app !== view.app) return view;
      const title = detailTitle(view, query, progress.items);
      if (!title || title.complete || (selected && !same(text(selected), title.listed))) return view;
      const fresh = await reread();
      if (!samePage(view, fresh)) return fresh;
      const confirmed = detailTitle(fresh, query, progress.items);
      const selector = itemSelector(view, title.node);
      if (!confirmed || !selector || confirmed.listed !== title.listed || text(confirmed.node) !== text(title.node)) return fresh;
      const hits = matchingControls(fresh, selector);
      if (hits.length !== 1 || hits[0] !== confirmed.node) return fresh;
      const result = plan.completeItemTitle(view, title.listed, title.node, fresh);
      if (result.finding) await saved(text(confirmed.node), result, fresh);
      return fresh;
    }

    const active = !namesOnly && session.observe(view, progress.items);
    if (active) {
      if (!session.readingReviews(view) ||
          !progress.items.find(i => i.title === active)?.missing.includes('reviews')) return view;
      const bodies = reviewControls(view);
      if (!bodies.length) return view;
      const fresh = await reread();
      if (!samePage(view, fresh) || session.observe(fresh, progress.items) !== active || !session.readingReviews(fresh)) return fresh;
      const again = new Set(reviewControls(fresh).map(text));
      const stable = bodies.filter(c => again.has(text(c)));
      if (stable.length) await saved(active, plan.saveItem(view, active, [], stable, fresh), fresh);
      return fresh;
    }

    const rows = results(view, query, progress);
    if (!rows.length) return view;
    const known = (title: Control) => progress.items.find(i => matchesItem(i, text(title)));
    const needsRow = (title: Control) => {
      const item = known(title);
      return item ? item.missing.some(field => field !== 'title' && field !== 'reviews') : progress.items.length < progress.required;
    };
    if (!namesOnly && !rows.some(r => needsRow(r.title))) return view;
    const fresh = await reread();
    const again = results(fresh, query, progress);
    if (!samePage(view, fresh) || again.length !== rows.length ||
        rows.some((r, i) => !same(text(r.title), text(again[i].title)))) return fresh;
    this.orderUnverified = namesOnly && !continuesRanking(progress.items, rows);
    if (this.orderUnverified) return fresh;

    this.observedList = true;
    for (const { title, details } of rows) {
      const current = plan.collectionProgress;
      if (!current) break;
      if (!needsRow(title) || (!known(title) && current.items.length >= current.required)) continue;
      const result = plan.saveItem(view, title, progress.needsDetails ? details : [], [], fresh);
      if (known(title) && result.outcome === 'DUPLICATE_FINDING') continue;
      if (!result.finding) return fresh; // A failed earlier row cannot be skipped.
      await saved(text(title), result, fresh);
    }
    return fresh;
  }
}
