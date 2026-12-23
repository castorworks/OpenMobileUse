import type { Control, Selector, View } from '../../devices/types.js';
import type { ConversationGoals } from './legacy-goals.js';
import type { FindingResult } from './findings.js';
import type { inspectFrame, screenControls } from './perception.js';
import { searchBaseline, searchField, searchResultMarker } from '../../features/search/verified-search.js';
import { containsPoint, matchingControls, uniqueSelector } from '../../execution/step-model.js';

type Collection = NonNullable<ConversationGoals['collectionProgress']>;
type TextLines = Awaited<ReturnType<typeof inspectFrame>>['screenText'];
type Targets = ReturnType<typeof screenControls>['targets'];
export const dynamicId = /^(?:\[\d+\])?viewid-\d+$/;
export function itemSelector(view: View, node: Control): Selector | undefined {
  if (dynamicId.test(node.id) && !node.editable && node.labels[0]?.trim()) {
    const label = { label: node.labels[0], role: node.role };
    if (matchingControls(view, label).length === 1) return label;
  }
  return uniqueSelector(view, node);
}
const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
export const reviewTab = /^(?:用户|顾客|买家|全部|查看全部|更多)?(?:评价|评论|点评|口碑|(?:customer\s+|all\s+)?(?:reviews?|comments?|ratings?))(?:\s*[(（]?\s*[\d.,万k+]+\s*[）)]?)?$/iu;
function heading(view: View) {
  // Some review pages expose an empty editor without its placeholder.
  // Require at least two different review filters in the same strip.
  const tabs: { name: string; node: Control }[] = [];
  for (const node of view.controls) {
    if (node.secret) continue;
    for (const label of node.labels) {
      const value = label.trim();
      if ((!node.editable && reviewTab.test(value)) ||
        /^(?:搜索(?:评价|评论)(?:内容)?|search (?:in )?(?:reviews|comments))$/iu.test(value)) return true;
      if (node.editable) continue;
      const filter = /^(好评|中评|差评|带图(?:\/视频)?|positive|negative|critical)(?:\s*[\d()（）.,万k+]+)?$/iu.exec(value);
      if (!filter) continue;
      const name = key(filter[1]);
      const b = node.bounds;
      if (tabs.some(t => t.name !== name && t.node !== node && t.node.bounds.y < b.y + b.height &&
        b.y < t.node.bounds.y + t.node.bounds.height)) return true;
      tabs.push({ name, node });
    }
  }
  return false;
}
const windowKey = (v: View) => JSON.stringify([v.app, v.windowIdentity ?? v.window, v.rotation, v.width, v.height]);

// A generic "See all" link is meaningful only on the same row as its
// section heading. Neighbouring product galleries often use identical links.
function reviewsLink(view: View, label: string, target?: Control) {
  if (reviewTab.test(label.trim())) return true;
  if (!target || !/^(?:查看全部|全部|更多|(?:see|view|show) all)\s*[>›»]?$/iu.test(label.trim())) return false;
  const { bounds: b } = target;
  return view.controls.some(c => !c.editable && !c.secret && c.labels.some(s => reviewTab.test(s.trim())) &&
    c.bounds.x + c.bounds.width <= b.x && c.bounds.y < b.y + b.height && b.y < c.bounds.y + c.bounds.height);
}

// A sticky toolbar may cover a recycled row which is still reported in the
// native list. Exclude passive labels behind a later, separately labelled
// hit surface. Keep the original tree for guards, locators and recording.
export function coveredLabels(view: View) {
  const hidden = new Set<Control>();
  const overlays: Control[] = [];
  const center = ({ bounds: b }: Control) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  for (let i = view.controls.length - 1; i >= 0; i--) {
    const node = view.controls[i];
    if (node.enabled && node.clickable && !node.editable &&
      node.bounds.height <= view.height / 8 && node.bounds.width >= view.width / 8 &&
      view.controls.slice(i + 1).some(c => c.labels[0] && !c.secret && containsPoint(node.bounds, center(c)))) {
      overlays.push(node);
    } else if (node.labels[0] && node.clickable === false && !node.editable && !node.secret &&
      overlays.some(overlay => containsPoint(overlay.bounds, center(node)))) hidden.add(node);
  }
  return hidden;
}

// A result list already on screen can satisfy the search prerequisite of a
// collection. Require an exact static header, a real result marker and a
// repeat reading. Never treat a prefilled input or autocomplete as a result.
export function existingResult(view: View, query: string) {
  if (view.controls.some(c => c.editable && (c.focused || c.secret))) return;
  const [header, other] = view.controls.filter(n => !n.editable && !n.secret &&
    n.bounds.y < view.height * 0.2 && n.labels[0] === query);
  if (!header || other) return;
  const baseline = searchBaseline(view, header);
  baseline.previous.clear();
  const marker = searchResultMarker(view, baseline, query);
  if (!marker) return;
  const hidden = coveredLabels(view);
  const [node, duplicate] = view.controls.filter(c => c.labels[0] === marker && !c.secret && !c.editable && !hidden.has(c));
  if (!node || duplicate || hidden.has(header) || !itemSelector(view, header) || !itemSelector(view, node)) return;
  return { header, node, marker, page: windowKey(view) };
}

// A previous search receipt does not override a different query in the
// current app. This also applies to individual save_item calls by the model.
export function conflictingQuery(view: View, query: string) {
  const field = searchField(view);
  if (field && (field.focused || field.value !== query)) return true;
  const top = view.controls.filter(c => !c.secret && !c.editable && c.labels[0] && c.bounds.y < view.height * 0.2);
  const named = top.filter(c => /^(?:search[_-]?)?(?:query|keyword)$/i.test(c.id.split('/').at(-1)!));
  if (named.length) return named.some(c => c.labels[0] !== query);
  if (top.some(c => c.labels[0] === query)) return false;
  return top.some(c => existingResult(view, c.labels[0]));
}

// An item title can scroll off screen when the review tab opens. Carry
// identity only along a confirmed title -> detail -> review path. A string
// supplied by the model or a checkpoint is never a navigation proof.
export class CollectionSession {
  private selected?: { title: string; app: string; page?: string; reviews?: boolean; reviewTap?: boolean; returning?: boolean };

  readingReviews(view: View) {
    return this.selected?.reviewTap && this.selected.page === windowKey(view) && heading(view);
  }

  opening(view: View) {
    const item = this.selected;
    return item && !item.page && !item.reviews && !item.returning && item.app === view.app;
  }

  observe(view: View, items: Collection['items']) {
    const selected = this.selected;
    if (!selected) return;
    const hidden = coveredLabels(view);
    const visible = new Set(view.controls.filter(c => !c.secret && !c.editable && !hidden.has(c)).flatMap(c => c.labels.map(key)));
    const titles = items.filter(item => visible.has(key(item.title)));
    const page = windowKey(view);
    if (selected.app !== view.app || (selected.page && selected.page !== page) ||
      titles.some(t => t.title !== selected.title) || (selected.returning && !heading(view)) ||
      (!titles.length && !(selected.reviews && heading(view)))) {
      this.selected = undefined;
      return;
    }
    selected.page = page;
    selected.returning = false;
    return selected.title;
  }

  moved(view: View, name: string, label: string | undefined, items: Collection['items'], target?: Control) {
    if (name === 'wait') return;
    const prior = this.selected;
    if (name === 'swipe' && prior?.page && heading(view)) {
      prior.reviews = true;
      return;
    }
    this.selected = undefined;
    if (name === 'back' && prior?.reviews) {
      // Only regain the binding if the previous title is visible again.
      this.selected = { title: prior.title, app: prior.app, returning: true };
      return;
    }
    if (name !== 'tap' || !label) return;
    const item = items.find(item => key(item.title) === key(label));
    if (item) this.selected = { app: view.app, title: item.title };
    else if (prior?.page === windowKey(view) && reviewsLink(view, label, target))
      this.selected = { app: view.app, title: prior.title, reviews: true, reviewTap: true };
  }
}

// OCR is a read-only evidence source. Give it a local role only for pairing
// two captures. The recorder converts these checks back to checkScreenText.
export const ocrRole = 'ScreenTextEvidence';
export function withLines(view: View, lines: TextLines) {
  const nodes = new Map<string, Control>();
  for (const [ref, line] of lines) {
    const x = Math.round(line.x * view.width), y = Math.round(line.y * view.height);
    if (view.controls.some(c => (c.editable || c.secret) &&
      x >= c.bounds.x && x < c.bounds.x + c.bounds.width && y >= c.bounds.y && y < c.bounds.y + c.bounds.height)) continue;
    nodes.set(ref, {
      id: '', role: ocrRole, labels: [line.text], bounds: { x, y, width: 1, height: 1 },
      editable: false, enabled: true, focused: false, secret: false,
    });
  }
  return { view: { ...view, controls: [...view.controls, ...nodes.values()] }, nodes };
}

export type ItemArgs = { target: string; details?: string[]; reviews?: string[] };
export function itemRefs(args: ItemArgs) {
  return [args.target, ...(args.details ?? []), ...(args.reviews ?? [])];
}

export function saveItem(plan: ConversationGoals, session: CollectionSession, args: ItemArgs, targets: Targets,
  before: View, fresh: View, active?: string, lines?: TextLines, reread?: TextLines): FindingResult {
  const rejected: FindingResult = { outcome: 'FINDING_UNVERIFIED', issue: 'item_source', checks: [] };
  if (new Set(itemRefs(args)).size !== itemRefs(args).length) return rejected;
  const prior = lines && withLines(before, lines);
  const after = reread && withLines(fresh, reread);
  const resolve = (ref: string) => targets.get(ref)?.node ?? prior?.nodes.get(ref);
  const title = args.target === 'active_item' ? active : resolve(args.target);
  if (!title || !plan.collectionProgress) return { ...rejected, issue: 'item_title' };
  if (typeof title === 'string' && session.observe(fresh, plan.collectionProgress.items) !== title)
    return { outcome: 'STALE_OBSERVATION', issue: 'item_stale', checks: [] };
  const details = (args.details ?? []).map(resolve);
  const reviews = (args.reviews ?? []).map(resolve);
  const complete = (nodes: (Control | undefined)[]): nodes is Control[] => nodes.every(Boolean);
  if (!complete(details) || !complete(reviews)) return rejected;
  const evidence = typeof title === 'string' ? [...details, ...reviews] : [title, ...details, ...reviews];
  const hidden = coveredLabels(before);
  if (evidence.some(node => hidden.has(node))) return rejected;
  for (const node of coveredLabels(fresh)) {
    if (evidence.some(n => n.role === node.role && node.labels[0] === n.labels[0] && (!n.id || node.id === n.id)))
      return { outcome: 'STALE_OBSERVATION', checks: [] };
  }
  if (after && prior) {
    // OCR lines do not have a shared card ancestor. Without a verified
    // detail-page binding only accept fields on the same line as the title.
    if (typeof title !== 'string' && [...details, ...reviews].some(node =>
      Math.abs(node.bounds.y + node.bounds.height / 2 - title.bounds.y - title.bounds.height / 2) > before.height * 0.015))
      return rejected;
    // Unique text alone is not enough if the list moved under the OCR labels.
    for (const ref of itemRefs(args)) {
      const node = prior.nodes.get(ref);
      if (!node) continue;
      const match = [...after.nodes.values()].find(c => c.labels[0] === node.labels[0]);
      if (!match || Math.abs(match.bounds.x - node.bounds.x) > before.width * 0.025 ||
        Math.abs(match.bounds.y - node.bounds.y) > before.height * 0.015)
        return { outcome: 'STALE_OBSERVATION', checks: [] };
    }
  }
  return plan.saveItem(prior?.view ?? before, title, details, reviews, after?.view ?? fresh);
}
