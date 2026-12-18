import { setTimeout as sleep } from 'node:timers/promises';
import { executeStep } from '../../execution/executor.js';
import { deviceCapabilities, layoutTree, type LayoutNode } from '../../perception/layout/native.js';
import { isTransientObservation, reason } from '../../execution/observation.js';
import {
  anonymousInput, guardObservation, screenAvailable, uniqueSelector,
  type Bounds, type Control, type StepDevice, type View,
} from '../../execution/step-model.js';

export type SearchRequest = { query: string; firstResult: boolean };
export type SearchEvidence = { query: string; first?: string };
export type SearchFailure = { reason: 'SEARCH_LAYOUT_UNAVAILABLE' | 'SEARCH_NOT_SUBMITTED' | 'SEARCH_RESULTS_UNVERIFIED'; actual?: string };
const openingQuote: Record<string, string> = { '」': '「', '”': '“', '』': '『', '"': '"', "'": "'" };

function asksToSubmit(after: string) {
  return /^[\s，,。；;、]*(?:(?:之?后|然后|再|并且|并|接着|随后)\s*)*(?:点(?:击)?|按(?:下)?|执行|发起|提交)?\s*[「“"]?搜(?:索|一下)(?!框|栏|词|结果)/u.test(after) ||
    /^[\s,;.]*(?:(?:and|then)\s+)*(?:(?:click|press|submit)\s+(?:the\s+)?)?["']?search\b/i.test(after);
}

function negatedEdit(prefix: string) {
  const clause = prefix.split(/[，,。；;！？!?\n]/u).at(-1) ?? '';
  return /不要|不用|禁止|不需要|别(?:把|将|在|去|$)|\b(?:do not|don't|never)\b/i.test(clause);
}

// An ordinary input tool call also identifies the intended field and literal. A failed write
// cannot satisfy a subsequent explicit submit even when the edit verb was not recognized.
export function asksToSubmitQuery(instruction: string, query: string) {
  if (!query) return false;
  for (let at = instruction.indexOf(query); at !== -1; at = instruction.indexOf(query, at + query.length)) {
    if (negatedEdit(instruction.slice(0, at))) continue;
    const after = instruction.slice(at + query.length);
    const opening = openingQuote[after.charAt(0)];
    if (opening && opening !== instruction[at - 1]) continue;
    if (asksToSubmit(opening ? after.slice(1) : after)) return true;
  }
  return false;
}

// Bind an explicit write-then-search request to the literal in the user's instruction, before tool selection.
export function requestedSearch(text: string): SearchRequest | undefined {
  if (!/搜|\bsearch\b/i.test(text)) return;
  const verb = /(?:(?:替换|改|换)[成为]|输入(?:关键词|搜索词)?|\breplace\b[^\n,;]{1,100}?\bwith\s+|\b(?:enter|type)\s+)/gi;
  const queries = new Set<string>();
  for (const match of text.matchAll(verb)) {
    if (negatedEdit(text.slice(0, match.index))) continue;
    const rest = text.slice(match.index! + match[0].length).trimStart();
    const quoted = /^(?:「([^」]+)」|“([^”]+)”|『([^』]+)』|"([^"]+)"|'([^']+)')/u.exec(rest);
    const bare = quoted ? null :
      /^([^，,。；;！？!?\n「“"'」”]+?)(?=\s*(?:[,，。；;]|然后|再(?:点|按|提交|搜)|并(?:点击|搜索)|\s+(?:then|and)\b))/i.exec(rest);
    const literal = (quoted?.slice(1).find(Boolean) ?? bare?.[1])?.trim();
    if (!literal || literal.length > 200) continue;
    // Merely editing a search box does not authorize submitting its contents.
    if (asksToSubmit(rest.slice((quoted ?? bare)![0].length))) queries.add(literal);
  }
  if (queries.size !== 1) return;
  return { query: [...queries][0], firstResult: /(?:第[一1]|首)(?:条|个|项|条搜索|个搜索).{0,8}结果|\bfirst\s+(?:search\s+)?result\b/i.test(text) };
}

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
  if (buttons.length !== 1) return;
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
function resultMarker(view: View, header: Control, baseline: SearchBaseline, query: string, submitted = false) {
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
  const lists = body.filter(c => /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/.test(c.role));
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
  if (!tab) return;
  return fresh.find(c => c.labels[0].includes(query) && lists.some(list =>
    list.bounds.y >= tab.bounds.y + tab.bounds.height && overlaps(list.bounds, c.bounds)))?.labels[0];
}

export function searchResultMarker(view: View, baseline: SearchBaseline, query: string) {
  const header = searchResultHeader(view, baseline, query);
  return header && resultMarker(view, header, baseline, query);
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
    sent: (submitted: boolean) => void;
    retryRead?: (attempt: number) => Promise<void>;
  }): Promise<SearchEvidence | SearchFailure> {
  const { query, firstResult } = request;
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
    screenAvailable(fresh);
    return fresh;
  };
  let inputSent = false, submitted = false;
  for (let attempt = 0; attempt < 2 && !submitted; attempt++) {
    screenAvailable(view);
    const form = sameForm(view);
    if (!form) break;
    actual = form.field.value;
    try {
      if (actual !== query) {
        if (attempt && (actual === undefined || actual !== original.value)) break;
        const previous = firstResult && resultCards(view, form.field);
        if (previous) previousLists.push(previous);
        const input = { kind: 'input' as const, selector: form.input, text: query, replace: true };
        await executeStep(device, identity, input, guardObservation(identity, view, input, screenAvailable), signal);
        inputSent = true;
        recovery?.sent(false);
      }
      view = await current();
      const ready = sameForm(view);
      actual = ready ? ready.field.value : undefined;
      if (!ready || actual !== query) continue;
      const tap = { kind: 'tap' as const, selector: ready.submit };
      let submitBounds = ready.field.bounds;
      await executeStep(device, identity, tap, guardObservation(identity, view, tap, fresh => {
        screenAvailable(fresh);
        const latest = sameForm(fresh);
        actual = latest?.field.value;
        if (!latest || actual !== query) throw Error('SEARCH_QUERY_CHANGED');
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
      recovery?.sent(true);
    } catch (error) {
      const code = reason(error);
      if (!['INPUT_NOT_VERIFIED', 'SEARCH_QUERY_CHANGED', 'STALE_OBSERVATION'].includes(code)) throw error;
      if (code === 'INPUT_NOT_VERIFIED') {
        inputSent = true;
        recovery?.sent(false);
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
      // Only the result read is retried after the submit receipt, including on replay.
      if (!isTransientObservation(reason(error))) {
        if (recovery) throw error;
        break;
      }
    }
    if (read < 4) await sleep(300, undefined, { signal });
    else if (recovery?.retryRead) await recovery.retryRead(read - 3);
    else break;
  }
  return { reason: submitted ? 'SEARCH_RESULTS_UNVERIFIED' : 'SEARCH_NOT_SUBMITTED', actual };
}
