import type { Bounds, StepDevice, View } from '../../devices/types.js';
import { withObservationSignal } from '../../execution/observation.js';
import { layoutTree, type LayoutNode } from '../../perception/layout/native.js';
import type { ExecutionTrace } from './task-verifier.js';
import { nativeLabelPrefix } from './native-label.js';

const opposite = { up: 'down', down: 'up', left: 'right', right: 'left' } as const;
type Direction = keyof typeof opposite;
export type ScrollEvidence = {
  finger: Direction;
  newLabels: number;
  newlyVisible?: string[];
  direction?: Direction;
  anchors?: number;
  minPx?: number;
  continuousMinPx?: number;
  viewportPx?: number;
};

type Anchor = Bounds & { id: string; role: string };
type Layout = {
  scope: string; regions: string; lists: Anchor[]; labels: Map<string, Anchor | null>;
  content: Set<string>; intersecting: Set<string>;
  cardLayout?: string;
};
const readingKey = (value: string) => nativeLabelPrefix(value.trim()).normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
const textRole = /^(?:.*\.)?(?:Text|TextView|StaticText|XCUIElementTypeStaticText|Label)$/;
const listRole = /(?:RecyclerView|ListView|ScrollView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/;
const substantial = (key: string) => (key.match(/\p{Script=Han}/gu)?.length ?? 0) >= 3 ||
  (key.match(/\p{L}/gu)?.length ?? 0) >= 5;
const titleId = /^(?:(?:tv|item|post|video|feed|weibo|status|result|card|text)[_-]?)?(?:title|caption|content|body|正文)(?:[_-]?text)?$/i;
const shortAction = /^(?:首页|关注|点赞|评论|转发|分享|收藏|更多|展开|全文|搜索|推荐|视频|用户|综合|全部|昨天|今天|刚刚|分钟前|小时前|home|like|more|back|send|post|save|edit)$/i;
const scopeKey = ({ app, window, windowIdentity, width, height, rotation }: View) =>
  JSON.stringify([app, window, windowIdentity, width, height, rotation]);

// Host-local only. Duplicate text may occur in separate rows, or on both a
// wrapper and a child. Never resolve those by order, position or resource ID.
function layout(view: View): Layout | undefined {
  const { app, window, width, height, controls } = view;
  if (!app || !window || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 ||
      view.visualFallback || controls.some(node => node.secret)) return;
  const labels = new Map<string, Anchor | null>();
  const content = new Set<string>(), intersecting = new Set<string>();
  const lists: Anchor[] = [];
  const regions = [];
  for (const node of controls) {
    const { x, y, width: w, height: h } = node.bounds;
    const list = listRole.test(node.role);
    if (list) lists.push({ id: node.id, role: node.role, x, y, width: w, height: h });
    if (list || (node.editable && node.focused))
      regions.push([node.id, node.role, x, y, w, h]);
    if (node.editable || !(w > 0 && h > 0 && x < width && y < height && x + w > 0 && y + h > 0)) continue;
    const fullyVisible = x >= 0 && y >= 0 && x + w <= width && y + h <= height;
    // Feed cards often expose text twice (wrapper and child), or only
    // through content descriptions. Count the text once, without treating
    // its location as a reliable displacement anchor.
    for (const label of node.labels) {
      const key = readingKey(label);
      // A clipped row or an earlier occurrence on a generic node still
      // excludes freshness. Only named content fields can add short titles.
      const long = substantial(key);
      if (long || /^\p{L}{2,4}$/u.test(key)) intersecting.add(key);
      const shortTitle = titleId.test(node.id?.split('/').at(-1) ?? '') && textRole.test(node.role) &&
        /^\p{L}{2,4}$/u.test(key) && !shortAction.test(key);
      if (fullyVisible && (long || shortTitle)) content.add(key);
    }
    const text = node.labels[0]?.trim().normalize('NFC');
    // Ignore short captions, counters, times and other unstable badges.
    if (!text || text.length > 500 || !substantial(text)) continue;
    labels.set(text, !fullyVisible || labels.has(text) || !textRole.test(node.role) ? null :
      { id: node.id, role: node.role, x, y, width: w, height: h });
  }
  const scope = scopeKey(view);
  return { scope, regions: JSON.stringify(regions), lists, labels, content, intersecting };
}

export function scrollStart(view: View, direction: string, sample?: ScrollSample) {
  if (!Object.hasOwn(opposite, direction)) return;
  const before = layout(view);
  const pixels = sample && imageRegion(view)?.signature === sample.signature ? sample : undefined;
  if (before && (before.intersecting.size || pixels)) {
    // Keep the immutable source only until the next read. Defer XML parsing
    // until after dispatch, outside the gesture's checked observation window.
    const source = typeof view.layout === 'string' && view.layout.includes('bounds=')
      ? { ...view, controls: [] } : undefined;
    return { before, finger: direction as Direction, source, pixels };
  }
}
type Start = NonNullable<ReturnType<typeof scrollStart>>;

// Accumulate only across an unchanged intermediate layout. Even a successful
// swipe may have lost overlap, changed lists or triggered a refresh.
function sameLayout(a: Layout, b: Layout) {
  if (a.scope !== b.scope || a.regions !== b.regions || a.labels.size !== b.labels.size ||
      a.cardLayout !== b.cardLayout) return false;
  if (a.content.size !== b.content.size || a.intersecting.size !== b.intersecting.size) return false;
  for (const key of a.content) if (!b.content.has(key)) return false;
  for (const key of a.intersecting) if (!b.intersecting.has(key)) return false;
  for (const [text, one] of a.labels) {
    const two = b.labels.get(text);
    if (one === two) continue;
    if (!one || !two || one.id !== two.id || one.role !== two.role || one.x !== two.x || one.y !== two.y ||
        one.width !== two.width || one.height !== two.height) return false;
  }
  return true;
}

function inside(box: Bounds, row: Bounds) {
  return row.x >= box.x && row.y >= box.y && row.x + row.width <= box.x + box.width &&
    row.y + row.height <= box.y + box.height;
}

// A flat tree cannot disambiguate repeated IDs or nested/overlapping
// scrollers. Retain the container identity on the host only.
function owner(lists: Anchor[], row: Anchor) {
  const box = lists.find(list => inside(list, row));
  if (!box?.id?.trim() || lists.some(other => other !== box && (box.id === other.id ||
      (box.x < other.x + other.width && other.x < box.x + box.width &&
       box.y < other.y + other.height && other.y < box.y + box.height)))) return;
  return box;
}

function displacement({ before, finger }: Start, after: Layout, viewportPx: number) {
  if (before.regions !== after.regions) return;
  const vertical = finger === 'up' || finger === 'down';
  const axis = vertical ? 'y' : 'x', other = vertical ? 'x' : 'y';
  const sign = finger === 'up' || finger === 'left' ? 1 : -1;
  const tolerance = Math.max(1, Math.min(4, Math.floor(viewportPx * 0.002)));
  let min = Infinity, max = 0, firstEnd = Infinity, lastStart = -Infinity, anchors = 0;
  let container: Anchor | undefined;
  for (const [text, old] of before.labels) {
    const fresh = after.labels.get(text);
    if (!old || !fresh || old.role !== fresh.role || old.id !== fresh.id ||
        old.width !== fresh.width || old.height !== fresh.height || old[other] !== fresh[other]) continue;
    const distance = (old[axis] - fresh[axis]) * sign;
    if (Math.abs(distance) <= tolerance) continue; // Fixed bars and tabs.
    if (distance < viewportPx * 0.03) return;
    // The region signatures above include IDs, roles and geometry for both
    // frames. Every moving anchor must stay inside the same unique box.
    container ??= owner(before.lists, old);
    if (!container || !inside(container, old) || !inside(container, fresh)) return;
    min = Math.min(min, distance);
    max = Math.max(max, distance);
    if (max - min > tolerance) return;
    firstEnd = Math.min(firstEnd, old[axis] + (vertical ? old.height : old.width));
    lastStart = Math.max(lastStart, old[axis]);
    anchors++;
  }
  // Separate rows, not multiple captions within one moving line.
  if (container && anchors >= 2 && lastStart - firstEnd >= viewportPx * 0.04)
    return { containerId: container.id, direction: opposite[finger], anchors, minPx: Math.floor(min), viewportPx };
}

// An Android feed can expose the same title on a card wrapper and its
// children. Only a real hierarchy establishes which list owns those nodes.
// Use the direct child as the moving unit, never count its captions twice.
type Cards = { box: Bounds; titles: Map<string, Bounds | null> };
function cardLists(view: View, layout: Layout) {
  const root = layoutTree(view);
  const lists = new Map<string, Cards | null>();
  function visit(node: LayoutNode, path: string[]) {
    const chain = node.id || node.kind === 'list' ? [...path, node.kind + '/' + node.id] : path;
    const box = node.box;
    if (node.kind === 'list' && box && box.height >= view.height / 3 &&
        inside({ x: 0, y: 0, width: view.width, height: view.height }, box)) {
      const key = JSON.stringify(chain);
      const titles = new Map<string, Bounds | null>();
      for (const card of node.children) {
        const bounds = card.box;
        if (!bounds || !inside(box, bounds)) continue;
        function add(part: LayoutNode) {
          if (part.kind === 'list') return; // A nested scroller owns its own evidence.
          if (part.box && inside(bounds!, part.box)) {
            for (const value of [part.text, part.description]) {
              if (!value || value.length > 500 || !substantial(value) ||
                  !layout.intersecting.has(readingKey(value))) continue;
              const text = value.normalize('NFC');
              if (!titles.has(text)) titles.set(text, bounds!);
              else if (titles.get(text) !== bounds) titles.set(text, null);
            }
          }
          part.children.forEach(add);
        }
        add(card);
      }
      lists.set(key, lists.has(key) ? null : { box, titles });
    }
    for (const child of node.children) visit(child, chain);
  }
  if (root) visit(root, []);
  return lists;
}

function cardDistance(before: Cards, after: Cards, sign: number, height: number) {
  const tolerance = Math.max(1, Math.min(4, Math.floor(height * 0.002)));
  const moved = new Map<Bounds, Bounds>();
  let min = Infinity, max = 0;
  for (const [text, old] of before.titles) {
    const fresh = after.titles.get(text);
    if (!old || !fresh || old.x !== fresh.x || old.width !== fresh.width) continue;
    if (moved.get(old) === fresh) continue;
    if (moved.has(old) || [...moved.values()].includes(fresh)) return;
    // Android clips bounds to the list. Compare only edges visible in both
    // samples. Never reconstruct a missing edge from the gesture length.
    const bottom = before.box.y + before.box.height;
    const deltas: number[] = [];
    if (old.y > before.box.y && fresh.y > before.box.y) deltas.push(old.y - fresh.y);
    if (old.y + old.height < bottom && fresh.y + fresh.height < bottom)
      deltas.push(old.y + old.height - fresh.y - fresh.height);
    if (!deltas.length || deltas.every(n => Math.abs(n) <= tolerance)) continue;
    for (const delta of deltas) {
      min = Math.min(min, sign * delta);
      max = Math.max(max, sign * delta);
    }
    if (min < height * 0.03 || max - min > tolerance) return;
    // Staggered grids can have two independent cards at the same Y.
    // Reject overlapping pairs, including overlays posing as feed items.
    for (const [a, b] of moved) if (overlap(a, old) || overlap(b, fresh)) return;
    moved.set(old, fresh);
  }
  if (moved.size >= 2) return { anchors: moved.size, minPx: Math.floor(min) };
}

function overlap(a: Bounds, b: Bounds) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function cardDisplacement({ source, before, finger }: Start, view: View, after: Layout) {
  if (!source || typeof view.layout !== 'string' || (finger !== 'up' && finger !== 'down')) return;
  try {
    const initial = cardLists(source, before), final = cardLists(view, after);
    let measured;
    for (const [containerId, old] of initial) {
      const fresh = final.get(containerId);
      if (!old || !fresh || !inside(old.box, fresh.box) || !inside(fresh.box, old.box)) continue;
      const movement = cardDistance(old, fresh, finger === 'up' ? 1 : -1, view.height);
      if (!movement) continue;
      if (measured) return; // More than one independently moving list.
      before.cardLayout = JSON.stringify([...old.titles]);
      after.cardLayout = JSON.stringify([...fresh.titles]);
      measured = { containerId, direction: opposite[finger], ...movement, viewportPx: view.height };
    }
    return measured;
  } catch {
    // An optional hierarchy cannot turn a dispatched swipe into a retry.
    return;
  }
}

// A long swipe can leave only the bottoms of thumbnails in common. Sample
// both sides of one unambiguous full-width vertical feed. Avoid the status
// bar, adjacent tabs, keyboards and independent scrolling surfaces.
function imageRegion(view: View) {
  if (view.visualFallback || view.visualMotion || view.width < 240 || view.height < 400 ||
      view.controls.some(c => c.secret)) return;
  const lists = view.controls.filter(c => listRole.test(c.role));
  const [list, another] = lists.filter(c => !/Horizontal/.test(c.role) && c.bounds.width >= view.width * 0.85 &&
    c.bounds.height >= view.height * 0.5);
  if (!list?.id?.trim() || another || lists.some(c => c !== list &&
      (c.id === list.id || overlap(c.bounds, list.bounds)))) return;
  const box = list.bounds;
  if (!inside({ x: 0, y: 0, width: view.width, height: view.height }, box) ||
      ![box.x, box.y, box.width, box.height].every(Number.isInteger)) return;
  // Android search results may keep focus in a pinned header after the
  // keyboard is dismissed. Never sample an editor or bridge a focus change.
  const editors = view.controls.filter(c => c.editable && c.focused);
  if (editors.length && (editors.length !== 1 || !editors[0].id ||
      editors[0].bounds.y + editors[0].bounds.height > box.y ||
      box.y + box.height !== view.height)) return;
  // A pinned filter strip can collapse while the underlying list keeps
  // its side and bottom edges. Match absolute display rows, never add the
  // released header height as scroll distance.
  const key = JSON.stringify([scopeKey(view), list.id, list.role, box.x, box.width, box.y + box.height,
    editors.map(c => [c.id, c.role, c.bounds])]);
  const titles = view.controls.filter(c => !c.editable && textRole.test(c.role) && substantial(c.labels[0] ?? ''))
    .map(c => [c.id, c.labels[0], c.bounds]);
  return { box, key, signature: JSON.stringify([key, box.y, titles]) };
}

const columns = 32, blockHeight = 24;
type ScrollSample = { key: string; signature: string; top: number; height: number; rows: Map<string, number | null>;
  lanes: Uint8Array[] };

export async function sampleScroll(device: StepDevice, view: View, signal: AbortSignal, checkAfter = false):
    Promise<ScrollSample | undefined> {
  const region = imageRegion(view);
  if (!region || !device.screenshot) return;
  const { key, signature, box } = region;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(checkAfter ? 8000 : 5500)]);
  try {
    const png = await withObservationSignal(budget, () => device.screenshot());
    budget.throwIfAborted();
    if (checkAfter) {
      const fresh = await withObservationSignal(budget, () => device.snapshot());
      if (imageRegion(fresh)?.signature !== signature) return;
    }
    const { default: sharp } = await import('sharp');
    const { data, info } = await sharp(png, { limitInputPixels: 16_000_000 }).removeAlpha().greyscale().raw()
      .toBuffer({ resolveWithObject: true });
    budget.throwIfAborted();
    if (info.width !== view.width || info.height !== view.height || info.channels !== 1) return;
    const rows = new Map<string, number | null>();
    // A tiny local average dampens resampling noise. Keep the original
    // vertical spacing and never match across the gutter.
    const lanes = [new Uint8Array(box.height * columns), new Uint8Array(box.height * columns)];
    // No resampling in Y. Require an exact, high-contrast scanline across
    // each lane. Even one repeated signature in either lane disqualifies it.
    const strip = Buffer.alloc(48);
    for (let y = box.y + 8; y < box.y + box.height - 8; y++) {
      for (let lane = 0; lane < 2; lane++) {
        for (let i = 0; i < columns; i++) {
          const x = box.x + Math.floor(box.width * (0.08 + lane * 0.5 + 0.34 * i / columns));
          const index = y * info.width + x;
          let sum = 0;
          for (const p of [index - info.width, index, index + info.width])
            sum += data[p - 1] + data[p] + data[p + 1];
          lanes[lane][(y - box.y) * columns + i] = Math.round(sum / 9);
        }
        let low = 255, high = 0, changes = 0;
        for (let i = 0; i < strip.length; i++) {
          const x = box.x + Math.floor(box.width * (0.08 + lane * 0.5 + 0.34 * i / strip.length));
          const value = strip[i] = data[y * info.width + x];
          low = Math.min(low, value);
          high = Math.max(high, value);
          if (i && Math.abs(value - strip[i - 1]) >= 8) changes++;
        }
        if (high - low < 48 || changes < 8) continue;
        const text = strip.toString('latin1');
        rows.set(text, rows.has(text) ? null : y * 2 + lane);
      }
    }
    return { key, signature, top: box.y, height: view.height, rows, lanes };
  } catch {
    signal.throwIfAborted();
    return;
  }
}

// A stack of eight scanlines must contain structure on both axes. Flat
// gradients, stripes, text baselines and repeated textures are poor anchors.
function textured(data: Uint8Array, y: number) {
  let horizontal = 0, vertical = 0, min = 255, max = 0;
  for (let j = 0; j < blockHeight; j += 3) {
    const start = (y + j) * columns;
    for (let i = start; i < start + columns; i++) {
      const value = data[i];
      if (i > start && Math.abs(value - data[i - 1]) >= 12) horizontal++;
      if (j && Math.abs(value - data[i - 3 * columns]) >= 8) vertical++;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return max - min >= 56 && horizontal >= 40 && vertical >= 18;
}

// Search a bounded number of positions. A competing match outside a
// two-row neighbourhood invalidates the block, even on the original side.
function matchBlock(source: Uint8Array, y: number, target: Uint8Array, anyMatch = false) {
  const count = columns * blockHeight / 3;
  const stop = target.length / columns - blockHeight - 8;
  let best = Infinity, row = -1;
  const nearby: number[] = [];
  for (let t = 8; t <= stop; t++) {
    let error = 0;
    for (let j = 0; j < blockHeight; j += 3) {
      const p = (y + j) * columns, q = (t + j) * columns;
      for (let x = 0; x < columns; x++) error += Math.abs(source[p + x] - target[q + x]);
      if (error > 10 * count) break;
    }
    if (error > 10 * count) continue;
    if (anyMatch && error <= 6 * count) return t;
    nearby.push(t, error);
    if (error < best) { row = t; best = error; }
  }
  if (best > 6 * count || !textured(target, row)) return;
  for (let i = 0; i < nearby.length; i += 2)
    if (Math.abs(nearby[i] - row) > 2 && nearby[i + 1] <= best + 3 * count) return;
  return row;
}

function blockShift(a: ScrollSample, b: ScrollSample, stationary: boolean) {
  const votes: number[][] = [[], []];
  for (const lane of [0, 1]) {
    const source = a.lanes[lane], target = b.lanes[lane];
    const end = source.length / columns - blockHeight - 8;
    // Cap the number of independent, non-overlapping probes on tall screens.
    for (let y = 8; y <= end; y += Math.max(blockHeight, Math.ceil(end / 100))) {
      if (!textured(source, y)) continue;
      const t = matchBlock(source, y, target);
      if (t === undefined || (!stationary && Math.abs(y + a.top - t - b.top) <= 2)) continue;
      const back = matchBlock(target, t, source);
      if (back === undefined || Math.abs(back - y) > 1) continue;
      if (matchBlock(source, y, b.lanes[1 - lane], true) !== undefined ||
          matchBlock(target, t, a.lanes[1 - lane], true) !== undefined) continue;
      votes[lane].push(y + a.top - t - b.top);
    }
  }
  if (votes.some(lane => lane.length < 3)) return;
  const shifts = votes.flat();
  const min = Math.min(...shifts), max = Math.max(...shifts);
  if (max - min > 2) return;
  if (stationary) return min === 0 && max === 0 ? 0 : undefined;
  // A fuzzy match certifies only a lower bound, never an exact distance.
  return min > 2 ? min - 2 : max < -2 ? max + 2 : undefined;
}

// Require multiple separated unique rows in each lane and exactly one
// common translation. A static header may remain fixed while content moves.
function imageShift(a: ScrollSample, b: ScrollSample, stationary = false) {
  if (a.key !== b.key || Math.abs(a.top - b.top) > .12 * a.height ||
      (stationary && a.signature !== b.signature)) return;
  const groups = new Map<number, { count: number; first: number; last: number }[]>();
  for (const [text, position] of a.rows) {
    const next = b.rows.get(text);
    if (position == null || next == null || position % 2 !== next % 2) continue;
    const delta = (position - next) / 2;
    const y = Math.floor(position / 2);
    let lanes = groups.get(delta);
    if (!lanes) {
      lanes = Array.from({ length: 2 }, () => ({ count: 0, first: y, last: y }));
      groups.set(delta, lanes);
    }
    const lane = lanes[position % 2];
    if (!lane.count++) lane.first = y;
    lane.last = y;
  }
  let measured: number | undefined;
  let singleLane: number | undefined;
  for (const [delta, lanes] of groups) {
    if (delta === 0 && !stationary) continue;
    const enough = lanes.filter(lane => lane.count >= 16 && lane.last - lane.first >= 48);
    if (!enough.length) continue;
    if (measured !== undefined || singleLane !== undefined) return;
    if (enough.length === 2) measured = delta;
    else singleLane = delta;
  }
  measured ??= blockShift(a, b, stationary);
  if (singleLane !== undefined && (measured === undefined || Math.abs(measured - singleLane) > 4)) return;
  // Expanding a header can translate the entire list without scrolling
  // the contents. Deduct any same-direction translation of the container.
  if (measured === undefined || !measured) return measured;
  const change = a.top - b.top;
  return Math.sign(change) === Math.sign(measured) && Math.abs(change) > 0
    ? Math.sign(measured) * Math.max(0, Math.abs(measured) - Math.abs(change)) : measured;
}

// Keep at most two native text maps in memory. Only counts and directions
// enter the trace, so a resume cannot silently bridge an unobserved interval.
export class ScrollTracker {
  private pending?: Start;
  private observed?: { index: number; keys: Set<string>; scope: string };
  private previous?: { after: Layout; index: number; finger: Direction; distance: number; containerId: string;
    pixels?: ScrollSample };

  begin(start: Start) { this.pending = start; this.observed = undefined; }

  isNewReading(trace: ExecutionTrace, view: View, value: string) {
    return this.observed?.index === trace.total && this.observed.scope === scopeKey(view) &&
      this.observed.keys.has(readingKey(value));
  }

  // Called only after independent ref verification. Retain the receipt ID
  // in the trace, never the raw text from either screen.
  link(trace: ExecutionTrace, id: string, field: { source: 'native' | 'ocr'; value: string }) {
    const entry = trace.recent.at(-1);
    if (!entry?.scroll || field.source !== 'native' || this.observed?.index !== trace.total ||
        entry.index !== trace.total || !this.observed.keys.has(readingKey(field.value))) return;
    const refs = entry.scroll.newlyVisible ??= [];
    if (!refs.includes(id)) refs.push(id);
  }

  async observe(trace: ExecutionTrace, view: View, device?: StepDevice, signal?: AbortSignal) {
    const start = this.pending;
    if (!start) return;
    this.pending = undefined;
    const previous = this.previous;
    this.previous = undefined;
    const entry = trace.recent.at(-1);
    if (!entry || entry.action !== 'swipe' || entry.outcome !== 'dispatched' ||
        entry.index !== trace.total || entry.scroll || entry.app !== view.app) return;
    const after = layout(view);
    if (!after || after.scope !== start.before.scope) return;
    const { before, finger } = start;
    const keys = new Set([...after.content].filter(text => !before.intersecting.has(text)));
    this.observed = { index: entry.index, keys, scope: after.scope };
    const newLabels = keys.size;
    const pixels = start.pixels && device && signal ? await sampleScroll(device, view, signal, true) : undefined;
    const shift = start.pixels && pixels ? imageShift(start.pixels, pixels) : undefined;
    const native = cardDisplacement(start, view, after) ??
      displacement(start, after, finger === 'up' || finger === 'down' ? view.height : view.width);
    const distance = shift !== undefined ? (finger === 'up' ? shift : -shift) : undefined;
    const measured = distance !== undefined && pixels
      ? distance >= view.height * 0.03 && (!native || Math.abs(native.minPx - distance) <= 4)
        ? { containerId: pixels.key, direction: opposite[finger], anchors: 2,
          minPx: Math.min(distance, native?.minPx ?? distance), viewportPx: view.height }
        : undefined
      : native;
    if (!measured) {
      entry.scroll = { finger, newLabels };
      return;
    }
    const { containerId, ...summary } = measured;
    const prior = previous && previous.containerId === containerId &&
      previous.index + 1 === entry.index && previous.finger === finger &&
      (previous.pixels && start.pixels ? imageShift(previous.pixels, start.pixels, true) === 0 :
        sameLayout(previous.after, before)) ? previous.distance : 0;
    const continuousMinPx = prior + measured.minPx;
    entry.scroll = { finger, newLabels, ...summary, continuousMinPx };
    this.previous = { after, index: entry.index, finger, distance: continuousMinPx, containerId,
      pixels: distance !== undefined ? pixels : undefined };
  }
}
