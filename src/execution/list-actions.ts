import { setTimeout as sleep } from 'node:timers/promises';
import type { Bounds, Control, Step, StepDevice, View } from '../devices/types.js';
import { recoverDevice } from '../skills/readiness.js';
import { screenAvailable } from './guards.js';
import { containsPoint, isScreenContainer, visibleCenter } from './selectors.js';

export type ListAction =
  | { kind: 'findInList'; label: string; direction: 'up' | 'down' }
  | { kind: 'scrollToEdge'; edge: 'top' | 'bottom' }
  | { kind: 'swipeRow'; label: string; direction: 'left' | 'right' }
  | { kind: 'openListItem'; label: string };

const maxSwipes = 8;
const listRole = /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/;
const rowRole = /(?:ListItem|Cell|CardView)$|^Row$/;
const markers = {
  top: /^(?:已(?:经)?到(?:达)?顶(?:部)?了?|列表顶部|top of (?:the )?list|start of (?:the )?list)[。.!！]?$/i,
  bottom: /^(?:已(?:经)?到(?:达)?底(?:部)?了?|列表底部|没有更多(?:内容|数据)?了?|暂无更多|全部加载完毕|end of (?:the )?list|no more (?:items|results|data))[。.!！]?$/i,
};

function clip(box: Bounds, area: Bounds): Bounds | undefined {
  const x = Math.max(box.x, area.x), y = Math.max(box.y, area.y);
  const width = Math.min(box.x + box.width, area.x + area.width) - x;
  const height = Math.min(box.y + box.height, area.y + area.height) - y;
  if (width > 0 && height > 0) return { x, y, width, height };
}

function point(view: View, x: number, y: number) {
  return { x: Math.floor(x) / (view.width - 1), y: Math.floor(y) / (view.height - 1) };
}

// A nested scroll view may wrap a real list. Never pick between two lists
// or promote arbitrary labels on a form to a scrollable surface.
function page(view: View) {
  screenAvailable(view);
  const screen = { x: 0, y: 0, width: view.width, height: view.height };
  const visible = view.controls.filter(c => !isScreenContainer(view, c) && clip(c.bounds, screen));
  const lists = visible.filter(c => listRole.test(c.role));
  if (!lists.length) lists.push(...visible.filter(c => /ScrollView$|^Scroll$/.test(c.role)));
  if (lists.length !== 1 || !lists[0].enabled || view.width < 2 || view.height < 2)
    throw Error('LIST_LAYOUT_UNAVAILABLE');
  const [list] = lists;
  const area = clip(list.bounds, screen)!;
  const items = visible.filter(c => c !== list && !c.editable && !c.navigation &&
    containsPoint(area, visibleCenter(view, c.bounds)));
  const labels = items.filter(c => c.labels.some(s => s.trim()));
  if (!labels.length) throw Error('LIST_LAYOUT_UNAVAILABLE');
  // Harmony can regenerate native ids on every dump. Progress must come
  // from visible content, never from a new id or a clock outside the list.
  const signature = JSON.stringify(labels.map(c => [c.labels, c.bounds]));
  const context = JSON.stringify([view.app, view.window, view.windowIdentity, view.rotation, view.width,
    view.height, list.role, list.id.replace(/^viewid-\d+$/, ''), area]);
  return { view, area, items, labels, signature, context };
}
type Page = ReturnType<typeof page>;

// Only suggest a list operation when the demonstration identifies a unique
// scroll surface and, for the final tap, the exact row that was hit.
export function recordingList(view: View, step: Step) {
  if (step.kind !== 'swipe' && !(step.kind === 'tap' && 'point' in step)) return;
  try {
    const p = page(view);
    const inside = (pt: { x: number; y: number }) =>
      containsPoint(p.area, { x: pt.x * (view.width - 1), y: pt.y * (view.height - 1) });
    if (step.kind === 'swipe') return inside(step.from) && inside(step.to) ? p.context : undefined;
    const point = { x: step.point.x * (view.width - 1), y: step.point.y * (view.height - 1) };
    const labels = p.labels.filter(c => !c.secret && containsPoint(c.bounds, point));
    if (labels.length === 1 && item(p, labels[0].labels[0]) === labels[0]) return p.context;
  } catch {
    // A normal swipe or tap is still recordable without a list.
  }
}

function item(p: Page, label: string) {
  const matches = p.labels.filter(c => c.labels.includes(label));
  if (matches.length > 1) throw Error('AMBIGUOUS_ELEMENT');
  if (matches.length && !matches[0].enabled) throw Error('ELEMENT_DISABLED');
  return matches[0];
}

function atEdge(p: Page, edge: keyof typeof markers) {
  const rows = p.labels.slice().sort((a, b) => a.bounds.y - b.bounds.y);
  const boundary = edge === 'top' ? rows[0] : rows.at(-1)!;
  return boundary.clickable !== true && boundary.labels.some(s => markers[edge].test(s.trim()));
}

// Loading a new suggestion, replacing all rows or merely assigning fresh
// accessibility ids is not proof of movement. Track unique overlapping rows.
function movedTowards(before: Page, after: Page, edge: keyof typeof markers) {
  const anchors = (p: Page) => {
    const rows = new Map<string, number | undefined>();
    for (const c of p.labels) {
      const key = JSON.stringify(c.labels);
      rows.set(key, rows.has(key) ? undefined : c.bounds.y + c.bounds.height / 2);
    }
    return rows;
  };
  const prior = anchors(before);
  const threshold = Math.max(4, before.area.height * 0.02);
  let moved = false;
  for (const [key, y] of anchors(after)) {
    const from = prior.get(key);
    if (from === undefined || y === undefined) continue;
    const shift = edge === 'bottom' ? from - y : y - from;
    if (shift < -threshold) return false;
    if (shift >= threshold) moved = true;
  }
  return moved;
}

function checkContext(initial: Page, fresh: View) {
  const next = page(fresh);
  if (initial.context !== next.context) throw Error('LIST_CONTEXT_CHANGED');
  return next;
}

function rowTarget(p: Page, target: Control) {
  const center = visibleCenter(p.view, target.bounds);
  const rows = p.items.filter(c => c.enabled && containsPoint(c.bounds, center) &&
    (rowRole.test(c.role) || (c.clickable && /Layout$|ViewGroup$|^Stack$/.test(c.role))) &&
    c.bounds.height <= p.area.height * 0.6);
  const row = rows.sort((a, b) => a.bounds.height - b.bounds.height)[0];
  if (target.clickable !== true && !row && !target.card && !(target.clickable !== false && /Button$/.test(target.role)))
    throw Error('LIST_LAYOUT_UNAVAILABLE');
  const box = clip(target.card?.bounds ?? row?.bounds ?? target.bounds, p.area);
  if (!box || !containsPoint(box, center)) throw Error('LIST_LAYOUT_UNAVAILABLE');
  return { center, box };
}

async function actOnRow(step: Extract<ListAction, { kind: 'swipeRow' | 'openListItem' }>,
  p: Page, device: StepDevice, signal?: AbortSignal) {
  const target = item(p, step.label);
  if (!target) throw Error('ELEMENT_NOT_FOUND');
  const { center, box } = rowTarget(p, target);
  const { view } = p;
  // Use the exact label's centre, including when a non-clickable text node
  // belongs to a tappable row. A row centre can hit an unrelated child.
  const tap = { kind: 'tap' as const, point: point(view, center.x, center.y) };
  signal?.throwIfAborted();
  if (step.kind === 'openListItem') {
    await device.perform(tap, view, undefined, signal);
    return;
  }
  // Keep the swipe short and away from screen edges. A full-width swipe
  // can commit the row's primary action instead of exposing the menu.
  if (box.width < 40 || box.width < p.area.width * 0.35) throw Error('LIST_LAYOUT_UNAVAILABLE');
  const left = point(view, box.x + box.width * 0.32, center.y);
  const right = point(view, box.x + box.width * 0.68, center.y);
  const [from, to] = step.direction === 'left' ? [right, left] : [left, right];
  await device.perform({ kind: 'swipe', from, to, duration: 380 }, view, undefined, signal);
}

export async function executeListAction(step: ListAction, view: View, device: StepDevice, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const initial = page(view);
  const current = async () => checkContext(initial, await recoverDevice(device, signal));
  let p = await current();
  if (p.signature !== initial.signature) throw Error('STALE_OBSERVATION');
  if (step.kind === 'openListItem' || step.kind === 'swipeRow') return actOnRow(step, p, device, signal);

  const edge = step.kind === 'scrollToEdge' ? step.edge : step.direction === 'up' ? 'bottom' : 'top';
  const seen = new Set<string>();
  let advanced = false;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    if (step.kind === 'findInList' && item(p, step.label)) return;
    if (atEdge(p, edge)) {
      if (step.kind === 'scrollToEdge') return;
      throw Error('LIST_ITEM_NOT_FOUND');
    }
    if (attempt === maxSwipes) throw Error('LIST_SCROLL_LIMIT');
    seen.add(p.signature);
    const { area, view } = p;
    if (area.height < 60 || area.width < 20) throw Error('LIST_LAYOUT_UNAVAILABLE');
    const x = area.x + area.width * 0.5;
    const top = point(view, x, area.y + area.height * 0.24);
    const bottom = point(view, x, area.y + area.height * 0.76);
    const [from, to] = edge === 'bottom' ? [bottom, top] : [top, bottom];
    await device.perform({ kind: 'swipe', from, to, duration: 450 }, view, undefined, signal);

    // Let scrolling settle. A completely stationary swipe can indicate an
    // edge only after the same list has moved in the requested direction.
    let previous: Page | undefined;
    let stationary = true;
    for (const ms of [110, 160, 240, 300]) {
      await sleep(ms, undefined, { signal });
      const fresh = await current();
      if (fresh.signature !== p.signature) stationary = false;
      if (fresh.signature !== p.signature && previous?.signature === fresh.signature) {
        advanced = movedTowards(p, fresh, edge);
        p = fresh;
        break;
      }
      previous = fresh;
    }
    if (step.kind === 'scrollToEdge' && advanced && stationary) return;
    if (seen.has(p.signature)) throw Error('LIST_NO_PROGRESS');
  }
}
