import type { Control, Platform, View } from '../../devices/types.js';
import type { Tool } from '../loop/protocol.js';
import { validateCall, type ToolArguments } from '../tools/definitions.js';
import { isWriteTarget } from '../../execution/intent.js';
import { containsPoint, matchingControls, pointInView } from '../../execution/step-model.js';
import { searchField, submitButtons } from '../../features/search/verified-search.js';
import { launchIdPattern } from '../../skills/application.js';
import type { ConversationGoals } from './goals.js';
import type { FindingResult } from './findings.js';
import { normalized } from './findings.js';
import { collectionRows } from './collection-rows.js';
import { CollectionSession, conflictingQuery, coveredLabels, itemSelector, reviewTab } from './collection-session.js';
import { completesTitle, reviewBody } from './item-collection.js';
import type { screenControls } from './perception.js';
import type { LocationScope } from './locate.js';

type Collection = NonNullable<ConversationGoals['collectionProgress']>;
type Native = ReturnType<typeof screenControls>;
type Saved = (title: string, result: FindingResult, fresh: View) => Promise<void>;
const text = (c: Control) => c.labels[0]?.trim().replace(/\s+/g, ' ') ?? '';
const same = (a: string, b: string) => normalized(a) === normalized(b);
type TitleRead = { listed: string; app: string; resolved?: string };
const matchesItem = (item: Collection['items'][number], label: string) =>
  same(item.title, label) || (!!item.listedTitle && same(item.listedTitle, label));
type LocalAction = {
  name: string; args: ToolArguments; rejected: null; rankedScroll?: number;
  commit(result: { outcome: string }): void;
};

const searchBarId = /(?:^|[_-])search[_-]?(?:bar|box|entry|input|field|keyword)$/i;
const searchLabel = /^(?:搜索(?:框|栏)?|search(?: bar| box)?)(?:[，,]\s*(?:按钮|button))?$/i;

function namedEntry(view: View, c: Control) {
  const id = c.id.split('/').at(-1)!;
  return c.bounds.y < view.height / 4 && (searchBarId.test(id) ||
    /^(?:search|(?:tv|et|iv)[_-]?search)$/i.test(id) || c.labels.some(l => searchLabel.test(l.trim())));
}

// An absent native entry and an ambiguous or disabled one are different.
// Vision can fill a gap in the tree, never override a conflicting control.
function unnamedToolbar(view: View) {
  return !view.controls.some(c => c.secret || c.editable || namedEntry(view, c));
}

const globalSearch: LocationScope = {
  description: '顶部工具栏中的全局搜索按钮（放大镜图标）',
  accepts(view, point) {
    if (point.y >= 0.25 || !unnamedToolbar(view)) return false;
    const pixel = pointInView(view, point);
    // A labelled tab or result is not an anonymous toolbar glyph. Some
    // toolkits attach the gesture to a wrapper around a passive image.
    return !view.controls.some(c => containsPoint(c.bounds, pixel) &&
      (c.navigation || (c.labels.length && c.bounds.height < view.height / 4)));
  },
};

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

function tab(view: View) {
  const hidden = coveredLabels(view);
  const tabs = view.controls.filter(c => c.enabled && !c.editable && !c.secret && !hidden.has(c) &&
    reviewTab.test(text(c)) && itemSelector(view, c));
  const bare = tabs.filter(c => /^(?:评价|评论|reviews?|comments?)$/i.test(text(c)));
  if (bare.length === 1) return bare[0];
  if (tabs.length === 1) return tabs[0];
}

// This controller only proposes actions that are already in the current
// policy-filtered tool offer. The ordinary dispatcher owns every gesture,
// including target freshness, recording, cancellation and loop detection.
export class CollectionRoute {
  private started = false;
  private lastMove?: string;
  private reused = false;
  private beforeScroll?: string;
  private scrollFrom?: string;
  private titleRead?: TitleRead;
  private readonly openedTitles = new Set<string>();
  private launched = false;
  private openedSearch = false;
  private advancedFrom?: number;
  private recoverOverlap = false;
  private recoveredAt?: number;
  orderUnverified = false;

  searchLocation(view: View) {
    return !this.openedSearch && unnamedToolbar(view) ? globalSearch : undefined;
  }

  // A verified search plan can only launch the specified app and enter a uniquely
  // identified search bar. The shared verified search owns all text entry.
  enter(app: string, inApp: boolean, view: View, native: Native, tools: Tool[], token: string,
    locatedEntry?: string): LocalAction | undefined {
    const propose = (name: string, fields: Record<string, string>) => {
      const args = validateCall(tools, name, JSON.stringify({ observationId: token, ...fields }));
      if (typeof args === 'string') return;
      return { name, args, rejected: null, commit: ({ outcome }: { outcome: string }) => {
        if (outcome !== 'dispatched') return;
        if (name === 'tap') this.openedSearch = true;
        else this.launched = true;
      } };
    };
    if (!inApp) {
      if (this.launched || this.openedSearch) return;
      return app.includes('.') && launchIdPattern.test(app)
        ? propose('launch_app', { app }) : propose('open_app_by_name', { name: app });
    }
    if (this.openedSearch) return;
    const bar = searchEntry(view);
    if (!bar && locatedEntry) return propose('tap', { target: locatedEntry });
    // A small search icon on a detail page may search within that item.
    // Leave its scope to the model, which can also go back to the main list.
    if (!bar || (!bar.editable && bar.bounds.width < view.width / 4)) return;
    const target = [...native.targets].find(([, entry]) => entry.node === bar)?.[0];
    if (target) return propose('tap', { target });
  }

  // Returning from a detail page often restores the old scroll position.
  // An exact query proves which search is open, not where its ranking starts.
  reuseResults() { this.reused = true; }
  get seekingStart() { return !!this.scrollFrom; }

  // A dispatched recovery action invalidates the local navigation intent.
  // Only a new pair of observations can restore the ranking.
  modelMoved(action: string) {
    if (action !== 'back' && action !== 'swipe') return;
    this.advancedFrom = undefined;
    this.beforeScroll = undefined;
    this.scrollFrom = undefined;
    this.recoverOverlap = false;
    if (action === 'back') {
      this.titleRead = undefined;
      this.openedSearch = false;
    }
  }

  async read(plan: ConversationGoals, session: CollectionSession, view: View,
    reread: () => Promise<View>, saved: Saved): Promise<View> {
    const query = plan.completedSearch;
    const progress = plan.collectionProgress;
    this.scrollFrom = undefined;
    if (!query || !progress) return view;
    const namesOnly = !progress.needsDetails && !progress.needsReviews;
    // A continuation has no live tap or selector. Rebind a clipped title
    // only from fresh evidence in the original app. If the user already
    // returned to the results, validate the list below instead.
    if (namesOnly && !resultHeader(view, query) && progress.items.length && (this.titleRead || !this.started)) {
      const app = this.titleRead?.app ?? plan.snapshot()?.findings?.app;
      if (app !== view.app) return view;
      const title = detailTitle(view, query, progress.items);
      if (!title || (this.titleRead && this.titleRead.listed !== title.listed)) return view;
      const fresh = await reread();
      if (!samePage(view, fresh)) return fresh;
      const confirmed = detailTitle(fresh, query, progress.items);
      const selector = itemSelector(view, title.node);
      if (!confirmed || !selector || confirmed.listed !== title.listed || text(confirmed.node) !== text(title.node)) return fresh;
      const hits = matchingControls(fresh, selector);
      if (hits.length !== 1 || hits[0] !== confirmed.node) return fresh;
      const resolved = text(confirmed.node);
      if (!title.complete) {
        const result = plan.completeItemTitle(view, title.listed, title.node, fresh);
        if (!result.finding) return fresh;
        await saved(resolved, result, fresh);
      }
      this.titleRead = { app, listed: title.listed, resolved };
      this.started = true;
      return fresh;
    }
    const active = !namesOnly && session.observe(view, progress.items);
    if (active) {
      if (!this.started || !session.readingReviews(view) ||
          !progress.items.find(i => i.title === active)?.missing.includes('reviews')) return view;
      const bodies = reviewControls(view);
      if (!bodies.length) return view;
      const fresh = await reread();
      if (session.observe(fresh, progress.items) !== active || !session.readingReviews(fresh)) return fresh;
      const again = new Set(reviewControls(fresh).map(text));
      const stable = bodies.filter(c => again.has(text(c)));
      if (stable.length) await saved(active, plan.saveItem(view, active, [], stable, fresh), fresh);
      return fresh;
    }
    const rows = results(view, query, progress);
    // A reused result page can be parked on a recommendation block.
    // Keep seeking the start through sparse screens without saving rows.
    const seeking = this.reused && !progress.items.length;
    const canSeek = seeking && (this.beforeScroll || (!progress.needsDetails && !progress.needsReviews));
    if (!rows.length && !(canSeek && resultHeader(view, query) && view.controls.some(c =>
        /(?:RecyclerView|ListView|CollectionView|Table)$|^(?:List|WaterFlow)$/.test(c.role) &&
        c.bounds.height > view.height / 2))) return view;
    const known = (title: Control) => progress.items.find(i => matchesItem(i, text(title)));
    const needsRow = (title: Control) => {
      const item = known(title);
      return item ? item.missing.some(field => field !== 'title' && field !== 'reviews') : progress.items.length < progress.required;
    };
    if (this.started && !namesOnly && !rows.some(r => needsRow(r.title))) return view;
    const fresh = await reread();
    const again = results(fresh, query, progress);
    if (!samePage(view, fresh) ||
        !resultHeader(fresh, query) || again.length !== rows.length ||
        rows.some((r, i) => !same(text(r.title), text(again[i].title)))) return fresh;
    if (namesOnly && !continuesRanking(progress.items, rows)) {
      // Inertial scrolling can move further than the requested distance.
      // Backtrack once after our own swipe. Don't collect anything until
      // a new pair of reads proves the overlap, or retry a reordered list.
      if (this.advancedFrom === progress.items.length && this.recoveredAt !== progress.items.length &&
          !rows.some(row => known(row.title))) {
        this.recoverOverlap = true;
        return fresh;
      }
      this.orderUnverified = true;
      return fresh;
    }
    this.titleRead = undefined;
    this.orderUnverified = false;
    this.advancedFrom = undefined;
    this.recoverOverlap = false;
    if (seeking) {
      const position = JSON.stringify([fresh.app, fresh.windowIdentity ?? fresh.window, fresh.width, fresh.height,
        (again.length ? again.map(r => r.title) : fresh.controls.filter(c => !c.editable && !c.secret && text(c)))
          .map(c => [text(c), c.bounds.x, c.bounds.y])]);
      if (this.beforeScroll !== position) {
        this.scrollFrom = position;
        return fresh;
      }
      if (!again.length) return fresh;
      this.reused = false;
    }
    for (const { title, details } of rows) {
      const current = plan.collectionProgress;
      if (!current) break;
      if (!needsRow(title) || (!known(title) && current.items.length >= current.required)) continue;
      const result = plan.saveItem(view, title, progress.needsDetails ? details : [], [], fresh);
      if (known(title) && result.outcome === 'DUPLICATE_FINDING') continue;
      if (!result.finding) return fresh; // A failed earlier row cannot be skipped.
      await saved(text(title), result, fresh);
    }
    this.started = true;
    return fresh;
  }

  next(plan: ConversationGoals, session: CollectionSession, active: string | undefined,
    view: View, platform: Platform, native: Native, tools: Tool[], token: string): LocalAction | undefined {
    const collection = plan.collectionProgress;
    if (this.orderUnverified || (!this.started && !this.seekingStart) || !collection || !plan.completedSearch) return;
    if (!collection.needsDetails && !collection.needsReviews) active = undefined;
    const position = this.scrollFrom;
    const reading = this.titleRead;
    const rows = position || reading || active ? [] : results(view, plan.completedSearch, collection);
    const reverse = this.recoverOverlap;
    const offer = (name: 'tap' | 'back' | 'swipe', target?: Control, listed?: string) => {
      const ref = target && [...native.targets].find(([, entry]) => entry.node === target)?.[0];
      const input = name === 'swipe' ? { direction: position || reverse ? 'down' : 'up' } : name === 'back' && platform === 'ios'
        ? { target: native.navigation.length === 1 ? native.navigation[0] : undefined } : { target: ref };
      const args = validateCall(tools, name, JSON.stringify({ observationId: token, ...input }));
      if (typeof args === 'string') return;
      const key = JSON.stringify([name, active, target && text(target), collection.items, position, reverse,
        name === 'swipe' && !position ? rows.map(r => r.title.bounds.y) : undefined]);
      if (key === this.lastMove) return;
      // Keep the last verified title below the top quarter of the screen.
      // On a sparse page a normal swipe could skip the only common row.
      const tail = rows.at(-1)?.title;
      let rankedScroll: number | undefined;
      if (name === 'swipe' && !collection.needsDetails && !collection.needsReviews) {
        if (reverse) rankedScroll = 0.16;
        else if (tail) rankedScroll = Math.min(0.32, Math.max(0.06, (tail.bounds.y / view.height - 0.25) * 0.75));
        else rankedScroll = 0.42;
      }
      return { name, args, rankedScroll, rejected: null, commit: ({ outcome }: { outcome: string }) => {
        if (outcome === 'dispatched') {
          this.lastMove = key;
          this.advancedFrom = name === 'swipe' && !position && !reverse ? collection.items.length : undefined;
          if (reverse) {
            this.recoveredAt = collection.items.length;
            this.recoverOverlap = false;
          }
          if (position) this.beforeScroll = position;
          if (listed) {
            this.openedTitles.add(listed);
            this.titleRead = { listed, app: view.app };
          }
          if (name === 'back') this.titleRead = undefined;
        }
      } };
    };
    if (position || (reverse && rows.length)) return offer('swipe');
    if (reading) {
      const heading = detailTitle(view, plan.completedSearch, collection.items);
      if (view.app === reading.app && heading?.listed === reading.listed && text(heading.node) === reading.resolved)
        return offer('back');
      return;
    }
    if (active) {
      const item = collection.items.find(i => i.title === active);
      if (!item) return;
      if (!item.missing.length) return offer('back');
      // A review tap can scroll the title and all attributes off screen.
      // Leave the planner a chance to save requested detail fields first.
      if (item.missing.some(field => field !== 'reviews') || session.readingReviews(view)) return;
      const link = tab(view);
      if (link) return offer('tap', link);
      return;
    }
    if (!rows.length) return;
    if (!collection.needsDetails && !collection.needsReviews && !continuesRanking(collection.items, rows)) return;
    for (const { title } of rows) {
      const item = collection.items.find(i => matchesItem(i, text(title)));
      if (!item) return;
      if (item.missing.includes('title'))
        return this.openedTitles.has(item.title) ? undefined : offer('tap', title, item.title);
      if (item.missing.includes('reviews')) return offer('tap', title);
      if (item.missing.length) return;
    }
    if (collection.items.length < collection.required) return offer('swipe');
  }
}

export function collectionHint(collection: Collection, active?: string) {
  if (active) {
    const item = collection.items.find(i => i.title === active);
    if (item && !item.missing.length) return 'This item is complete. Return to the result list to work on the next missing item.';
    if (item?.missing.some(field => field !== 'reviews'))
      return 'Use save_item with target active_item for the missing attributes before leaving this detail page. Do not repeat stored fields.';
    return 'Use save_item for active_item with visible review bodies, or open the reviews tab if needed. Do not repeat stored details.';
  }
  if (collection.items.length < collection.required)
    return 'Save each new matching title and its same-row details with save_item before leaving the list. Scroll for the remaining titles.';
  return 'Open the next saved title with missing fields. Save evidence before leaving it. Do not revisit completed items.';
}
