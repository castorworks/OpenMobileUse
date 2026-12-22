import type { Bounds, Control, View } from '../../devices/types.js';
import { isWriteTarget } from '../../execution/intent.js';
import { containsPoint, screenAvailable } from '../../execution/step-model.js';
import { layoutTree, type LayoutNode } from '../../perception/layout/native.js';
import { coveredLabels, dynamicId, itemSelector } from './collection-session.js';
import { normalized, sameCard } from './findings.js';
import { byPosition, clippedTitle, titleId, titleText } from './item-collection.js';

export type CollectionRow = { title: Control; details: Control[] };
type Field = { node: Control; depth: number };
type Row = { fields: Field[]; box?: Bounds; summaries?: string[] };
type RowGroup = { listings: CollectionRow[]; jobs: CollectionRow[]; unverified: Control[] };
const text = (c: Control) => c.labels[0]?.trim().replace(/\s+/g, ' ') ?? '';
const key = (b: Bounds, value: string) => JSON.stringify([b.x, b.y, b.width, b.height, value]);

function visible(view: View, box: Bounds | undefined, b: Bounds) {
  return b.x >= 0 && b.y >= 0 && b.x + b.width <= view.width && b.y + b.height <= view.height &&
    (!box || containsPoint(box, { x: b.x + b.width / 2, y: b.y + b.height / 2 }));
}

// Count only self-contained values. Bare integers are often likes or post
// counters. A sentence containing a price is not a price control.
function metric(node: Control) {
  const s = normalized(text(node));
  if (/^(?:[0-9]\.\d{1,2}|(?:[0-9](?:\.\d{1,2})?|10)(?:分|星|★|\/(?:5|10)|stars?)|(?:评分|rating):?\d(?:\.\d{1,2})?)$/.test(s)) return 'rating';
  if (/^(?:人均|价格|price)?(?:[¥$€£]\d[\d,.]*(?:元|\/人|起)?|\d[\d,.]*(?:元|\/人|usd|cny|rmb))$/.test(s)) return 'price';
  if (/^\d+(?:\.\d+)?[-~至]\d+(?:\.\d+)?(?:k|千|万)(?:[·x]\d+薪)?$/.test(s)) return 'salary';
  if (/^\d[\d.,万千k+]*(?:条(?:评价|点评|评论)?|人评价|评论|评价|点评|reviews?|comments?)$/.test(s)) return 'count';
  if (/^[<>≤]?\d+(?:\.\d+)?(?:公里|千米|米|英里|km|m|miles?)$/.test(s)) return 'distance';
}

// Use only direct native list children as owners. A nested menu, gallery or
// review list cannot contribute a title or a price to its containing result.
function nativeLists(root: LayoutNode, controls: Control[]) {
  const labels = new Map<string, Control | undefined>();
  for (const c of controls) {
    const k = key(c.bounds, text(c));
    labels.set(k, labels.has(k) ? undefined : c);
  }
  const lists: Row[][] = [];
  function visit(list: LayoutNode) {
    if (list.kind !== 'list') return list.children.forEach(visit);
    const rows = list.children.map(row => {
      const fields: Field[] = [];
      const summaries: string[] = [];
      function collect(node: LayoutNode, depth: number) {
        if (node.kind === 'list') return;
        if (node.kind === 'other' && node.box && row.box && (node.text || node.description) &&
            key(node.box, '') === key(row.box, '')) {
          for (const label of [node.text, node.description]) if (label) summaries.push(normalized(label));
        }
        if (node.kind === 'text' && node.box) {
          const value = (node.text || node.description).trim().replace(/\s+/g, ' ');
          const control = labels.get(key(node.box, value));
          if (control) fields.push({ node: control, depth });
        }
        for (const child of node.children) {
          // Virtualized lists sometimes repeat their item wrapper when
          // recycling a cell. Collapse only an identical, named single-child
          // container. A different label, geometry or list keeps its depth.
          const repeated = node.kind === 'other' && child.kind === 'other' && node.children.length === 1 &&
            !node.text && !child.text && node.description && node.description === child.description &&
            node.id === child.id && node.box && child.box && key(node.box, '') === key(child.box, '');
          collect(child, repeated ? depth : depth + 1);
        }
      }
      collect(row, 0);
      return { fields, box: row.box, summaries };
    });
    lists.push(rows);
    // A paging list can wrap the real results list in its current page.
    // Each list still owns only its direct rows, including their non-list descendants.
    list.children.forEach(visit);
  }
  visit(root);
  return lists;
}

// Android can expose repeated native cards without a RecyclerView. Keep
// different parent paths separate, even if the resource IDs happen to match.
function androidCards(controls: Control[]) {
  const rows = new Map<string, Row>();
  for (const node of controls) {
    if (!node.card) continue;
    const { bounds, label } = node.card;
    const k = key(bounds, label);
    const row = rows.get(k) ?? { box: bounds, fields: [] };
    row.fields.push({ node, depth: 0 });
    rows.set(k, row);
  }
  return [...rows.values()];
}

// A two-column feed may have no price or rating. Require a native title
// identifier or a full-card accessibility summary beginning with the exact
// caption. Author names, counters and text on covers are not title evidence.
function gridTitles(view: View, rows: Row[], hidden: Set<Control>, lastTitle?: string): CollectionRow[] {
  const cards = rows.filter((row): row is Row & { box: Bounds } => !!row.box)
    .sort((a, b) => byPosition(a.box, b.box));
  const previous: (Bounds | undefined)[] = [undefined, undefined];
  const titles: CollectionRow[] = [];
  const seen = new Set<string>();
  const mid = view.width / 2;
  for (const { box, fields, summaries } of cards) {
    const column = box.x >= mid ? 1 : 0;
    const prior = previous[column];
    if (box.width < view.width / 3 || box.x < 0 || box.x + box.width > mid * (column + 1) ||
        (prior && (prior.y + prior.height > box.y || prior.x !== box.x || prior.width !== box.width))) return [];
    previous[column] = box;
    const [title, other] = fields.map(f => f.node).filter(node => titleId(node) ||
      summaries?.some(s => s.startsWith(normalized(text(node)) + ',')));
    if (!title || !visible(view, box, title.bounds) || hidden.has(title)) {
      // A prior card can scroll under the toolbar. Only a saved title
      // linking the two pages can authorize collecting any further rows.
      if (lastTitle && !titles.length && box.y < view.height / 4) continue;
      if (box.y + box.height >= view.height) break;
      return [];
    }
    const value = text(title);
    if (other || !titleText(clippedTitle(value) ?? value) || metric(title) || isWriteTarget(title) ||
        !itemSelector(view, title) || seen.has(normalized(value))) return [];
    seen.add(normalized(value));
    titles.push({ title, details: [] });
  }
  if (!previous[0] || !previous[1] || (titles.length < 2 && !(lastTitle && seen.has(normalized(lastTitle))))) return [];
  return titles;
}

function candidates(view: View, rows: Row[], hidden: Set<Control>, lastTitle?: string) {
  const groups = new Map<string, RowGroup>();
  for (const { fields, box } of rows) {
    if (box && box.width < view.width / 2) continue;
    fields.sort((a, b) => byPosition(a.node.bounds, b.node.bounds));
    const first = fields[0];
    if (!first) continue;
    const { node: title, depth } = first;
    const b = title.bounds;
    if (!titleText(clippedTitle(text(title)) ?? text(title)) || metric(title) || hidden.has(title) ||
        !visible(view, box, b) || (title.card && title.card.label !== text(title))) continue;
    // A listing can show a price before it has a rating. Its title still
    // occupies the same position in the same native row structure.
    const id = dynamicId.test(title.id) || title.id === text(title) ? '' : title.id;
    const path = title.card?.ancestor.replace(/\[@(?:text|content-desc|hint)=.*$/s, '');
    const signature = JSON.stringify([title.role, id, depth, path]);
    const group: RowGroup = groups.get(signature) ?? { listings: [], jobs: [], unverified: [] };
    groups.set(signature, group);
    if (isWriteTarget(title) || !itemSelector(view, title)) {
      group.unverified.push(title);
      continue;
    }
    const values = new Map<string, Control>();
    for (const { node } of fields.slice(1)) {
      const r = node.bounds;
      if (r.y > b.y + b.height * 4) break;
      const kind = metric(node);
      if (!kind || values.has(kind) || !sameCard(title, node) || hidden.has(node) || !visible(view, box, r)) continue;
      values.set(kind, node);
    }
    const anchor = ['rating', 'price', 'salary'].find(kind => values.has(kind));
    // The first line of figures belongs to the heading. A price below a
    // separate ratings strip may instead belong to a coupon or a menu item.
    const summary = anchor && values.get(anchor)?.bounds;
    if (!summary || summary.y > b.y + 2.5 * b.height) {
      group.unverified.push(title);
      continue;
    }
    const price = values.get('price')?.bounds;
    if (price && price.y >= summary.y + summary.height) values.delete('price');
    const entries = anchor === 'salary' ? group.jobs : group.listings;
    // Identical ratings/prices still establish the native row structure.
    // Only independently locatable fields may be read back as evidence.
    entries.push({ title, details: [...values.values()].filter(node => itemSelector(view, node)) });
  }
  return [...groups.values()].flatMap(({ listings, jobs, unverified }) => [listings, jobs].filter(group => {
    if (!group.length || new Set(group.map(r => normalized(text(r.title)))).size !== group.length) return false;
    group.sort((a, b) => byPosition(a.title.bounds, b.title.bounds));
    // A clipped row or sticky toolbar may hide a summary while leaving
    // its native title readable. It can only link a previously verified page,
    // never introduce a new result or supply additional fields.
    const anchor = (node: Control) => !!lastTitle && normalized(text(node)) === normalized(lastTitle);
    const [prior, duplicate] = unverified.filter(anchor);
    if (prior && !duplicate && prior.bounds.y < group[0].title.bounds.y &&
        (prior.bounds.height < group[0].title.bounds.height || prior.bounds.y < view.height / 4) &&
        !isWriteTarget(prior) && itemSelector(view, prior))
      group.unshift({ title: prior, details: [] });
    if (group.length === 1 && !anchor(group[0].title)) return false;
    const first = group[0].title.bounds;
    const last = group[group.length - 1].title.bounds;
    const aligned = (b: Bounds) => Math.abs(b.x - first.x) <= view.width * 0.08;
    // Headers and footers can lack summaries. A matching title between
    // two confirmed rows, however, leaves a gap in the requested ranking.
    if (unverified.some(({ bounds: b }) => aligned(b) && b.y > first.y && b.y < last.y)) return false;
    return group.every(({ title }, i) => {
      const b = title.bounds;
      return aligned(b) &&
        (!i || group[i - 1].details.every(c => c.bounds.y + c.bounds.height <= b.y));
    });
  }));
}

// The caller verifies the search page and re-reads every proposed field.
// Never infer a list from loose controls or choose between competing lists.
export function collectionRows(view: View, lastTitle?: string, titlesOnly = false): CollectionRow[] {
  if (view.controls.some(c => c.editable && c.focused)) return [];
  let tree: LayoutNode | undefined;
  try { screenAvailable(view); tree = layoutTree(view); }
  catch { return []; }
  const controls = view.controls.filter(c => c.enabled && !c.secret && !c.editable &&
    /(?:TextView|StaticText)$|^Text$/.test(c.role) && text(c));
  const lists = tree ? nativeLists(tree, controls) : [];
  if (!lists.length) lists.push(androidCards(controls));
  const hidden = coveredLabels(view);
  const matches = lists.flatMap(rows => {
    const grid = titlesOnly && gridTitles(view, rows, hidden, lastTitle);
    return grid && grid.length ? [grid] : candidates(view, rows, hidden, lastTitle);
  });
  return matches.length === 1 ? matches[0] : [];
}
