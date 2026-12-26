import { setTimeout as sleep } from 'node:timers/promises';
import { targetImpacts } from '../../execution/intent.js';
import { executeStep } from '../../execution/executor.js';
import { deviceCapabilities, layoutTree, type LayoutNode } from '../../perception/layout/native.js';
import { matchesInputCrop, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { isTransientObservation, reason } from '../../execution/observation.js';
import {
  anonymousInput, guardObservation, screenAvailable, uniqueSelector,
  type Bounds, type Control, type StepDevice, type View,
} from '../../execution/step-model.js';

export type SearchRequest = { query: string; firstResult: boolean };
// Comparison only. Never rewrite text sent to a device or recorded for replay.
export const searchAttemptKey = (query: string) => query.normalize('NFC').trim();

// Scope OCR to the original search row and one impending submission. The
// executor rechecks the window and field again immediately before dispatch.
export async function searchCropProof(device: StepDevice, view: View, field: Control, query: string,
  signal: AbortSignal, recognize?: ScreenTextRecognizer) {
  const [button, other] = submitButtons(view, field);
  if (searchField(view) !== field || !button || other || targetImpacts(button).length ||
      !await matchesInputCrop(device, view, field, query, signal, recognize)) return;
  return (fresh: View, input: Control) => {
    const [submit, duplicate] = submitButtons(fresh, input);
    return fresh.app === view.app && fresh.window === view.window &&
      fresh.windowIdentity === view.windowIdentity && fresh.rotation === view.rotation &&
      fresh.width === view.width && fresh.height === view.height && input.focused === true && !input.value && !input.showingHint &&
      searchField(fresh) === input && !!submit && !duplicate && !targetImpacts(submit).length &&
      input.id === field.id && input.role === field.role && !fresh.controls.some(c => c.secret || (c.editable && c !== input)) &&
      containsBounds(input.bounds, field.bounds) && containsBounds(field.bounds, input.bounds);
  };
}

export type SearchEvidence = { query: string; first?: string };
export type SearchFailure = { reason: 'SEARCH_LAYOUT_UNAVAILABLE' | 'SEARCH_NOT_SUBMITTED' | 'SEARCH_RESULTS_UNVERIFIED'; actual?: string };
export function submitButtons(view: View, field: Control) {
  return view.controls.filter(c => c.enabled && !c.secret && !c.editable &&
    c.labels.some(l => /^(?:搜索|search)(?:[，,]\s*(?:按钮|button))?$/i.test(l.trim())) &&
    c.bounds.y < field.bounds.y + field.bounds.height && field.bounds.y < c.bounds.y + c.bounds.height);
}

export function searchField(view: View) {
  const fields = view.controls.filter(c => c.enabled && c.editable && !c.secret);
  const named = fields.filter(c =>
    /search|query|keyword|搜索/i.test([c.id.split('/').at(-1), c.role, ...c.labels.filter(l => l !== c.value)].join(' ')));
  if (named.length) return named.length === 1 ? named[0] : undefined;
  const paired = fields.filter(c => submitButtons(view, c).length === 1);
  if (paired.length === 1) return paired[0];
}

export function searchForm(view: View) {
  const field = searchField(view);
  if (!field) return;
  const buttons = submitButtons(view, field);
  if (buttons.length !== 1 || targetImpacts(buttons[0]).length) return;
  const input = uniqueSelector(view, field) ?? anonymousInput(view, field);
  const submit = uniqueSelector(view, buttons[0]);
  if (input && submit) return { field, input, submit };
}

const resultList = /results?(?:[_-]?(?:list|container|recycler))?$|results?[_-]?view/i;
const resultTitle = /^(?:desc|(?:result[_-]?|item[_-]?|media[_-]?|video[_-]?)?title|caption)$/i;
const category = /^(?:全部|综合|视频|用户|商品|图片|直播|笔记|文章|商户|商家|店铺|内容|服务|酒店|职位|All|Top|Videos?|Users?|Shops?|Images?|Posts?|Stores?|Products?|Places?|Jobs?|Hotels?|Services?)$/i;
const suggestion = /(?:^|[_-]|search)(?:sug|suggest(?:ions?)?|autocomplete|history|recommend(?:ations?)?)(?:$|[_-]|list|view|container)/i;
const suggestionHeading = /^(?:搜索历史|历史搜索|搜索记录|最近搜索|联想词?|搜索建议|搜索联想|猜你想搜|大家都在搜|热门搜索|推荐搜索|搜索推荐|相关推荐|猜你喜欢|推荐|Search history|Recent searches|Suggestions|Recommended searches)$/i;
const emptyResults = /^(?:(?:暂无|没有|无|未找到|没有找到|未搜到|未搜索到)(?:相关的?)?(?:搜索)?(?:结果|内容|笔记|商品|信息|视频)|No (?:matching |search )?results(?: found)?)[。.!！]?$/i;
const isText = (c: Control) => !c.editable && !c.secret && /^(?:Text|(?:.*\.)?TextView|XCUIElementTypeStaticText)$/.test(c.role);
const sameRow = (a: Bounds, b: Bounds) => a.y < b.y + b.height && b.y < a.y + a.height;
const overlaps = (a: Bounds, b: Bounds) => sameRow(a, b) && a.x < b.x + b.width && b.x < a.x + a.width;
const containsBounds = (box: Bounds, item: Bounds) => item.x >= box.x && item.y >= box.y &&
  item.x + item.width <= box.x + box.width && item.y + item.height <= box.y + box.height;

// Keep only the search row and the texts already visible below it. A changed
// window, reordered cards or a newly visible search term alone prove nothing.
export function searchBaseline(view: View, field: Control) {
  const { app, width, height, rotation } = view;
  const previous = new Set(view.controls.filter(c => isText(c) && c.bounds.y >= field.bounds.y + field.bounds.height)
    .map(c => c.labels[0]).filter(Boolean));
  return { app, width, height, rotation, bounds: { ...field.bounds }, previous };
}

type SearchBaseline = ReturnType<typeof searchBaseline>;

// Result pages often replace the input with a static label at the same
// position. Never substitute an echo elsewhere for an empty or wrong value.
export function searchResultHeader(view: View, baseline: SearchBaseline, query: string) {
  if (!query.trim() || view.app !== baseline.app || view.width !== baseline.width ||
      view.height !== baseline.height || view.rotation !== baseline.rotation) return;
  const row = view.controls.filter(c => overlaps(c.bounds, baseline.bounds));
  const fields = row.filter(c => c.editable);
  const named = searchField(view);
  if (named || fields.length) {
    const [field] = fields;
    if (fields.length === 1 && (!named || field === named) && !field.secret && field.value === query) return field;
    return;
  }
  const titles = row.filter(c => isText(c) && c.labels.length);
  if (titles.length === 1 && titles[0].labels[0] === query) return titles[0];
}

// A flat control snapshot can establish that a search returned results.
// Only the ordered hierarchy below may establish *which* result was first.
function resultMarker(view: View, header: Control, baseline: SearchBaseline, query: string, submitted = false, titles?: string[]) {
  const body = view.controls.filter(c => !c.secret && !c.editable && c.bounds.y >= header.bounds.y + header.bounds.height);
  if (body.some(c => suggestion.test(c.id.split('/').at(-1)!))) return;
  // Some result feeds insert related searches between real listings. A
  // static header and category strip can only use evidence ABOVE that
  // section. History, autocomplete and editable forms remain ineligible.
  let cutoff = Infinity;
  for (const c of body) for (const label of c.labels) {
    if (!suggestionHeading.test(label)) continue;
    if (header.editable || !/^(?:猜你想搜|大家都在搜|相关推荐|Recommended searches)$/i.test(label)) return;
    cutoff = Math.min(cutoff, c.bounds.y);
  }
  const fresh = body.filter(c => isText(c) && c.bounds.y + c.bounds.height <= cutoff &&
    c.labels[0] && c.labels[0] !== query && !baseline.previous.has(c.labels[0]));
  const empty = fresh.find(c => emptyResults.test(c.labels[0]));
  if (empty && cutoff === Infinity) return empty.labels[0];
  const isList = (c: Control) => /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/.test(c.role);
  const lists = body.filter(isList);
  const results = lists.filter(c => resultList.test(c.id));
  if (results.length === 1 && cutoff === Infinity) {
    const title = fresh.find(c => resultTitle.test(c.id.split('/').at(-1)!) && overlaps(results[0].bounds, c.bounds));
    if (title) return title.labels[0];
  }

  // Unnamed feeds expose neither a result id nor titles. Require a horizontal
  // category strip and new query-bearing content in a list beneath that strip.
  const tabs = body.filter(c => category.test(c.labels[0]));
  const tab = tabs.find(a => tabs.some(b => a.labels[0] !== b.labels[0] &&
    sameRow(a.bounds, b.bounds) && !overlaps(a.bounds, b.bounds)));
  // Some apps expose only the editable search bar. In that case the exact
  // field after a verified button tap still proves submission, never results.
  if (submitted && header.editable && !tab && !lists.length) return query;
  const marker = tab && fresh.find(c => c.labels[0].includes(query) && lists.some(list =>
    list.bounds.y >= tab.bounds.y + tab.bounds.height && overlaps(list.bounds, c.bounds)))?.labels[0];
  // A full-screen recycler can contain the search bar and just one category.
  // Require separate content cards, not two labels from the same suggestion.
  if (header.editable || !tabs.length || view.controls.some(c => c.editable && c.focused)) return marker;
  const strip = tab ?? tabs[0];
  const below = strip.bounds.y + strip.bounds.height;
  const containers = body.filter(c => c.clickable && c.bounds.y >= below &&
    c.bounds.y < cutoff && /Layout|ViewGroup|Card|Cell|ListItem/.test(c.role));
  const images = body.filter(c => /Image/.test(c.role));
  for (const list of view.controls.filter(isList)) {
    if (list.secret || suggestion.test(list.id.split('/').at(-1)!)) continue;
    const boxes: Bounds[] = [];
    const labels = new Set<string>();
    for (const card of containers) {
      if (!containsBounds(list.bounds, card.bounds) || boxes.some(b => overlaps(b, card.bounds))) continue;
      // A floating footer can cover the last thumbnail. A card title must
      // occupy its own area, not sit on the image or another clickable overlay.
      const image = images.find(img => containsBounds(card.bounds, img.bounds));
      if (!image) continue;
      const title = fresh.find(c => containsBounds(card.bounds, c.bounds) && !overlaps(image.bounds, c.bounds) &&
        /\p{L}/u.test(c.labels[0]) && !category.test(c.labels[0]) && !c.clickable &&
        !containers.some(other => other !== card && !containsBounds(card.bounds, other.bounds) &&
          overlaps(other.bounds, c.bounds)))?.labels[0];
      if (!title || labels.has(title)) continue;
      labels.add(title);
      boxes.push(card.bounds);
    }
    const hit = [...labels].find(text => text.includes(query));
    if (labels.size >= 2 && hit) {
      titles?.push(...labels);
      return marker ?? hit;
    }
  }
  return marker;
}

export function searchResultMarker(view: View, baseline: SearchBaseline, query: string, titles?: string[]) {
  const header = searchResultHeader(view, baseline, query);
  return header && resultMarker(view, header, baseline, query, false, titles);
}

export function confirmedSearchResult(view: View, baseline: SearchBaseline, query: string): boolean {
  return !!searchResultMarker(view, baseline, query);
}

function* descendants(node: LayoutNode): Generator<LayoutNode> {
  yield node;
  for (const child of node.children) yield* descendants(child);
}

// Use the order of visible cards in a single outer list, never that of loose labels.
function resultCards(view: View, field: Control) {
  const root = layoutTree(view);
  if (!root) return;
  const tabs = new Set(view.controls.filter(c => /Button|Tab/.test(c.role)).flatMap(c => c.labels)
    .filter(l => category.test(l)));
  for (const node of descendants(root)) if (node.box && (suggestion.test(node.id) ||
      (node.box.y >= field.bounds.y + field.bounds.height && suggestionHeading.test(node.text)))) return;

  const lists: LayoutNode[] = [];
  function collect(node: LayoutNode) {
    const { box } = node;
    if (node.kind === 'list' && box && box.y >= field.bounds.y + field.bounds.height &&
        (resultList.test(node.id) ||
         (tabs.size >= 2 && box.height > view.height / 4))) {
      lists.push(node);
      return;
    }
    node.children.forEach(collect);
  }
  collect(root);
  if (lists.length !== 1) return;
  const list = lists[0], listBox = list.box!;
  const rows = list.children.flatMap(el => {
    const box = el.box;
    return box && box.y + box.height > listBox.y && box.y < listBox.y + listBox.height &&
      box.x + box.width > listBox.x && box.x < listBox.x + listBox.width ? [{ el, box }] : [];
  }).sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const titles = rows.slice(0, 2).map(row => {
    for (const el of descendants(row.el)) {
      if (!el.box) continue;
      // A live card names the room on its cover. Its audience count can change.
      const room = /^(.+?的直播间)[，,]\s*(?:正在直播|直播中)(?:[，,]|$)/u.exec(el.description);
      if (room && el.box.width >= row.box.width / 2 && el.box.y < row.box.y + row.box.height / 2)
        return room[1];
      if (el.kind === 'text' && resultTitle.test(el.id) && el.text) return el.text;
    }
    return '';
  });
  if (titles[0]) return { first: titles[0], next: titles[1] };
}

export function firstSearchResult(view: View, field: Control) {
  return resultCards(view, field)?.first;
}

export async function executeVerifiedSearch(device: StepDevice, identity: string, initial: View,
  request: SearchRequest, signal: AbortSignal,
  recovery?: {
    sent: (submitted: boolean, baseline: SearchBaseline) => void;
    available?: (view: View) => void;
    verifyCrop?: (view: View, field: Control, query: string) => ReturnType<typeof searchCropProof>;
  }): Promise<SearchEvidence | SearchFailure> {
  const { query, firstResult } = request;
  const available = recovery?.available ?? screenAvailable;
  if (firstResult && !deviceCapabilities(device, initial).structuredResults)
    return { reason: 'SEARCH_LAYOUT_UNAVAILABLE' };
  let view = initial, actual: string | undefined;
  const original = searchField(initial);
  if (!original) return { reason: 'SEARCH_NOT_SUBMITTED' };
  const baseline = searchBaseline(initial, original);
  const alreadyMatched = original.value === query;
  const previousLists: { first: string; next?: string }[] = [];
  const sameForm = (fresh: View) => {
    if (fresh.app !== initial.app || fresh.width !== initial.width || fresh.height !== initial.height ||
        fresh.rotation !== initial.rotation || (fresh.window !== initial.window &&
        (!initial.windowIdentity || fresh.windowIdentity !== initial.windowIdentity))) return;
    const form = searchForm(fresh);
    if (!form || !overlaps(form.field.bounds, original.bounds) ||
        fresh.controls.some(c => c !== form.field && c.editable && overlaps(c.bounds, original.bounds))) return;
    // A replaced field may authorize a submit of the exact value, never another write.
    if (form.field.value === query || (form.field.role === original.role && form.field.id === original.id)) return form;
  };
  const current = async () => {
    signal.throwIfAborted();
    const fresh = await device.snapshot();
    signal.throwIfAborted();
    available(fresh);
    return fresh;
  };
  let inputSent = false, submitted = false, checkedCrop = false;
  for (let attempt = 0; attempt < 2 && !submitted; attempt++) {
    available(view);
    const form = sameForm(view);
    if (!form) break;
    actual = form.field.value;
    try {
      if (inputSent && actual !== query && (actual || checkedCrop || !recovery?.verifyCrop)) break;
      if (actual !== query && !inputSent) {
        if (attempt && (actual === undefined || actual !== original.value)) break;
        const previous = firstResult && resultCards(view, form.field);
        if (previous) previousLists.push(previous);
        const input = { kind: 'input' as const, selector: form.input, text: query, replace: true };
        await executeStep(device, identity, input, guardObservation(identity, view, input, available), signal);
        inputSent = true;
        recovery?.sent(false, baseline);
      }
      view = await current();
      const ready = sameForm(view);
      actual = ready ? ready.field.value : undefined;
      if (!ready) continue;
      const proof = inputSent && !actual && ready.field.id === original.id && ready.field.role === original.role
        ? await recovery?.verifyCrop?.(view, ready.field, query) : undefined;
      if (inputSent && !actual) checkedCrop = true;
      if (actual !== query && !proof) continue;
      const tap = { kind: 'tap' as const, selector: ready.submit };
      let submitBounds = ready.field.bounds;
      await executeStep(device, identity, tap, guardObservation(identity, view, tap, fresh => {
        available(fresh);
        const latest = sameForm(fresh);
        actual = latest?.field.value;
        if (!latest || (actual !== query && !proof?.(fresh, latest.field))) throw Error('SEARCH_QUERY_CHANGED');
        submitBounds = latest.field.bounds;
        const previous = firstResult && resultCards(fresh, latest.field);
        if (previous) previousLists.push(previous);
        if (!firstResult) for (const text of searchBaseline(fresh, latest.field).previous) baseline.previous.add(text);
      }), signal);
      // Typing can shrink a full-width placeholder. Match the result header
      // against the verified editor at submit, excluding adjacent toolbar
      // labels while retaining the pre-edit text set for freshness checks.
      baseline.bounds = { ...submitBounds };
      submitted = true;
      recovery?.sent(true, baseline);
    } catch (error) {
      const code = reason(error);
      if (!['INPUT_NOT_VERIFIED', 'SEARCH_QUERY_CHANGED', 'STALE_OBSERVATION'].includes(code)) throw error;
      if (code === 'INPUT_NOT_VERIFIED') {
        inputSent = true;
        recovery?.sent(false, baseline);
      }
      view = await current();
      actual = view.app === initial.app ? searchForm(view)?.field.value : undefined;
    }
  }
  // Some keyboards or apps submit during text entry, removing the form
  // before the driver can verify the edit. From here on, only read the phone.
  if (!submitted && (!inputSent || view.app !== initial.app || searchForm(view)))
    return { reason: 'SEARCH_NOT_SUBMITTED', actual };

  let lastList: ReturnType<typeof resultCards>, sawReload = false;
  let lastMarker: string | undefined;
  for (let read = 0; ; read++) {
    try {
      view = await current();
      const field = searchResultHeader(view, baseline, query);
      actual = field ? query : view.app === initial.app ? searchField(view)?.value : undefined;
      const list = firstResult && field ? resultCards(view, field) : undefined;
      if (field && !list) sawReload = true;
      if (!firstResult) {
        const marker = field && resultMarker(view, field, baseline, query, submitted);
        if (marker && marker === lastMarker) return { query };
        lastMarker = marker;
      }
      if (list && lastList?.first === list.first && lastList.next === list.next) {
        const changed = previousLists.every(old => old.first !== list.first ||
          (old.next && list.next && old.next !== list.next));
        if (changed || (alreadyMatched && sawReload)) return { query, first: list.first };
      }
      lastList = list;
    } catch (error) {
      signal.throwIfAborted();
      actual = undefined;
      lastList = undefined;
      lastMarker = undefined;
      // Only the result read is retried after the submit receipt.
      if (!isTransientObservation(reason(error))) {
        if (recovery) throw error;
        break;
      }
    }
    if (read < 4) await sleep(300, undefined, { signal });
    else break;
  }
  return { reason: submitted ? 'SEARCH_RESULTS_UNVERIFIED' : 'SEARCH_NOT_SUBMITTED', actual };
}
