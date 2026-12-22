import { hasWrittenValue, matchingControls, type Control, type Selector, type View } from '../../execution/step-model.js';
import { searchBaseline, searchField, searchForm, searchResultMarker, submitButtons } from '../../features/search/verified-search.js';
import { conversationSearch } from './goals.js';

type Edit = { before: View; field: Control; selector: Selector; text: string };
type Unconfirmed = Edit & {
  search?: ReturnType<typeof searchBaseline>;
  previousResults?: Set<string>;
  replacement?: Selector;
  alreadyVisible: boolean;
  recordSearch: boolean;
  requireResults: boolean;
  written: boolean;
  submitted?: boolean;
};

const resultKey = (node: Control) => JSON.stringify([node.id, node.role, node.labels]);
const displays = (node: Control, text: string) =>
  !node.editable && !node.secret && node.labels[0] === text && /Text(?:View)?$/.test(node.role);

// A re-render can replace an edit control including its id. Position alone
// isn't an identity: also require its unique, non-value label in the same window.
function replacementValue(edit: Edit, view: View) {
  const { before, field, text } = edit;
  if (before.app !== view.app || before.window !== view.window || before.rotation !== view.rotation ||
      before.width !== view.width || before.height !== view.height || !text) return false;
  const labels = field.labels.filter(label => label && label !== field.value && label !== text);
  const matches = (node: Control) => node.editable && node.role === field.role &&
    node.labels.some(label => labels.includes(label));
  const [candidate, other] = view.controls.filter(matches);
  if (!candidate || other || !candidate.enabled || candidate.secret || candidate.value !== text ||
      before.controls.filter(matches).length !== 1 || (field.id && view.controls.some(n => n.id === field.id))) return false;
  const a = candidate.bounds, b = field.bounds;
  return a.x === b.x && a.y === b.y && a.height === b.height && a.width === b.width;
}

function resultMarker(edit: Unconfirmed, view: View) {
  if (view.app !== edit.before.app || !edit.text.trim()) return;
  if (edit.search) return searchResultMarker(view, edit.search, edit.text);
  // An editor can turn into a read-only detail view on save. A value already
  // visible in the original view or still present in an editor is ambiguous.
  if (edit.alreadyVisible || view.controls.some(c => c.editable)) return;
  const values = view.controls.filter(c => displays(c, edit.text));
  if (values.length !== 1) return;
  if (edit.field.id && values[0].id === edit.field.id) return edit.field.id;
  if (view.controls.some(c => c !== values[0] && !c.secret &&
      /^(?:已保存|保存成功|修改成功|更新成功|Saved|Changes saved|Updated)[。.!！]?$/i.test(c.labels[0]))) return 'saved';
}

// A write can reach the phone without the driver being able to read it back.
// Keep the repeat guard for this turn even if later evidence settles the goal.
export class InputEvidence {
  private readonly attempts: { app: string; fieldId: string; text: string }[] = [];
  private pending: Unconfirmed[] = [];

  defer({ before, field, selector, text }: Edit, instruction = '', written = false) {
    // A plain "search for X" can use ordinary input/tap tools. Seeing X in
    // the edit box alone must not satisfy a request for search results.
    const editOnly = /(?:不要|不用|不|别|勿)(?:点击?|按)?(?:搜索?|提交)|\b(?:don't|do not|never)\s+(?:search|submit)\b/i.test(instruction);
    const direct = !editOnly && !!text.trim() && (conversationSearch(instruction)?.query === text ||
      instruction.split(text).slice(0, -1).some(prefix =>
        /(?:搜(?:索|一下)?|\bsearch(?:\s+for)?)\s*[「“『"']?\s*$/i.test(prefix)));
    if (written && !direct) return;
    const identified = searchField(before);
    const single = direct && !identified && before.controls.filter(c => c.editable).length === 1;
    const search = !editOnly && (identified === field || single) ? searchBaseline(before, field) : undefined;
    const requireResults = !!search && direct;
    if (written && !requireResults) return;
    if (this.pending.some(edit => edit.before.app === before.app && edit.text === text &&
        (edit.field.id === field.id || (edit.search && search)))) return;
    this.attempts.push({ app: before.app, fieldId: field.id, text });
    const recordSearch = !written && !!search && text.length <= 200 && searchForm(before)?.field === field;
    const alreadyVisible = before.controls.some(c => displays(c, text));
    // Keep the field peers and the pre-action evidence, not the full UI tree.
    const controls = before.controls.filter(node => node.editable && node.role === field.role);
    this.pending.push({ before: { ...before, layout: undefined, controls }, field, selector, text,
      search, recordSearch, alreadyVisible, requireResults, written });
  }

  attempted(app: string, field: Control, text: string) {
    // A refreshed query control may have a new resource id. Do not issue
    // the same write again to the same search row while awaiting its effect.
    if (this.pending.some(edit => edit.search && edit.before.app === app && edit.text === text &&
        edit.field.role === field.role && edit.field.bounds.x === field.bounds.x &&
        edit.field.bounds.y === field.bounds.y)) return true;
    return this.attempts.some(previous => previous.app === app && previous.text === text &&
      (!previous.fieldId || !field.id || previous.fieldId === field.id));
  }

  observe(view: View) {
    this.pending = this.pending.filter(edit => {
      if (!edit.submitted && hasWrittenValue(edit.before, view, edit.field, edit.selector.label, edit.text))
        edit.written = true;
      return !edit.written || edit.requireResults || edit.submitted;
    });
    return this.pending.some(edit => !edit.written && !resultMarker(edit, view) && !replacementValue(edit, view));
  }

  get pendingCount() { return this.pending.length; }

  hasResult(view: View) {
    return this.pending.some(edit => !!resultMarker(edit, view) ||
      (!edit.requireResults && !edit.submitted && replacementValue(edit, view)));
  }

  selected(view: View, node: Control) {
    if (node.editable || !this.pending.length) return;
    const field = searchField(view);
    const buttons = field && submitButtons(view, field);
    let deferSubmit = false;
    for (const edit of this.pending) {
      if (edit.before.app !== view.app || !edit.text.trim()) continue;
      if (edit.search && field && buttons?.length === 1 && buttons[0] === node) {
        for (const label of searchBaseline(view, field).previous) edit.search.previous.add(label);
        edit.submitted = true;
        deferSubmit ||= edit.recordSearch;
      } else if (node.labels.includes(edit.text))
        edit.previousResults = new Set(view.controls.filter(n => !n.editable).map(resultKey));
    }
    return deferSubmit;
  }

  verified(app: string, selector: Selector, text: string) {
    for (const edit of this.pending) {
      if (edit.before.app === app && edit.text === text && edit.field.role === selector.role)
        edit.replacement = selector;
    }
  }

  // Result evidence must survive a second live read. Commit it before leaving
  // the result screen so follow-up steps don't lose a verified earlier goal.
  settle(previous: View, fresh: View) {
    const searches: { query: string; recordSearch: boolean }[] = [];
    this.pending = this.pending.filter(edit => {
      if (!edit.requireResults && !edit.submitted && replacementValue(edit, previous) && replacementValue(edit, fresh)) return false;
      const marker = resultMarker(edit, previous);
      if (!marker || resultMarker(edit, fresh) !== marker) return true;
      if (!edit.search && marker === 'saved' &&
          this.pending.some(other => other !== edit && other.before.app === fresh.app && other.text === edit.text)) return true;
      if (edit.search) searches.push({ query: edit.text,
        recordSearch: edit.recordSearch && (!!edit.submitted || (edit.requireResults && !edit.previousResults)) });
      return false;
    });
    return searches;
  }

  blocksFinish(view: View, evidence?: Control) {
    return this.pending.some(edit => {
      if (edit.submitted || edit.requireResults) return true;
      if (!evidence || view.app !== edit.before.app || matchingControls(view, edit.selector).length) return true;
      // A suggestion can lead straight to a detail page without a verified
      // input. The result must be cited independently of the suggestion.
      if (edit.previousResults && !evidence.editable && !view.controls.some(c => c.editable) &&
          !edit.previousResults.has(resultKey(evidence))) return false;
      if (!edit.replacement || !evidence.editable || evidence.value !== edit.text) return true;
      const matches = matchingControls(view, edit.replacement);
      return matches.length !== 1 || matches[0] !== evidence;
    });
  }

  get pendingSearch() {
    return this.pending.find(edit => edit.submitted || edit.requireResults);
  }
}
