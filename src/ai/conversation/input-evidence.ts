import { hasWrittenValue, matchingControls, type Control, type Selector, type View } from '../../execution/step-model.js';
import { searchAttemptKey, searchBaseline, searchField, searchForm, searchResultMarker, submitButtons } from '../../features/search/verified-search.js';

type Edit = { before: View; field: Control; selector: Selector; text: string };
type Unconfirmed = Edit & {
  search?: ReturnType<typeof searchBaseline>;
  previousResults?: Set<string>;
  replacement?: Selector;
  alreadyVisible: boolean;
  recordSearch: boolean;
  submitted?: boolean;
};

const resultKey = (node: Control) => JSON.stringify([node.id, node.role, node.labels]);
const displays = (node: Control, text: string) =>
  !node.editable && !node.secret && node.labels[0] === text && /Text(?:View)?$/.test(node.role);

export const searchRowKey = (view: View, field: Control) =>
  JSON.stringify([view.app, view.window, field.role, field.bounds.x, field.bounds.y]);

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
// Keep the repeat guard for this turn even if a later read confirms the edit.
export class InputEvidence {
  private readonly attempts: { app: string; fieldId: string; text: string }[] = [];
  private pending: Unconfirmed[] = [];

  replaceSearch(before: View, field: Control) {
    // Supersede only the unsubmitted edit on this row, never a submit receipt.
    const key = searchRowKey(before, field);
    this.pending = this.pending.filter(edit => !edit.search || edit.submitted ||
      searchRowKey(edit.before, edit.field) !== key);
  }

  defer({ before, field, selector, text }: Edit, written = false) {
    const search = searchField(before) === field ? searchBaseline(before, field) : undefined;
    if (search) {
      if (!written && this.pending.some(edit => edit.search &&
          searchRowKey(edit.before, edit.field) === searchRowKey(before, field) &&
          searchAttemptKey(edit.text) === searchAttemptKey(text))) return;
      this.replaceSearch(before, field);
    }
    if (written) return;
    if (!search && this.pending.some(edit => edit.before.app === before.app && edit.text === text &&
        edit.field.id === field.id)) return;
    this.attempts.push({ app: before.app, fieldId: field.id, text });
    const recordSearch = !!search && text.length <= 200 && searchForm(before)?.field === field;
    const alreadyVisible = before.controls.some(c => displays(c, text));
    // Keep the field peers and the pre-action evidence, not the full UI tree.
    const controls = before.controls.filter(node => node.editable && node.role === field.role);
    this.pending.push({ before: { ...before, layout: undefined, controls }, field, selector, text,
      search, recordSearch, alreadyVisible });
  }

  attempted(app: string, field: Control, text: string) {
    // A refreshed query control may have a new resource id. Do not issue
    // the same write again to the same search row while awaiting its effect.
    if (this.pending.some(edit => edit.search && edit.before.app === app && searchAttemptKey(edit.text) === searchAttemptKey(text) &&
        edit.field.role === field.role && edit.field.bounds.x === field.bounds.x &&
        edit.field.bounds.y === field.bounds.y)) return true;
    return this.attempts.some(previous => previous.app === app && previous.text === text &&
      (!previous.fieldId || !field.id || previous.fieldId === field.id));
  }

  observe(view: View) {
    this.pending = this.pending.filter(edit => edit.submitted ||
      !hasWrittenValue(edit.before, view, edit.field, edit.selector.label, edit.text));
    return this.pending.some(edit => !resultMarker(edit, view) && !replacementValue(edit, view));
  }

  get pendingCount() { return this.pending.length; }

  hasResult(view: View) {
    return this.pending.some(edit => !!resultMarker(edit, view) ||
      (!edit.submitted && replacementValue(edit, view)));
  }

  selected(view: View, node: Control, ocrQuery?: string) {
    if (node.editable || !this.pending.length) return;
    const field = searchField(view);
    const buttons = field && submitButtons(view, field);
    let deferSubmit = false;
    for (const edit of this.pending) {
      if (edit.before.app !== view.app || !edit.text.trim()) continue;
      if (edit.search && field && (field.value === edit.text || ocrQuery === edit.text) &&
          buttons?.length === 1 && buttons[0] === node) {
        edit.search.bounds = { ...field.bounds };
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
      if (!edit.submitted && replacementValue(edit, previous) && replacementValue(edit, fresh)) return false;
      const marker = resultMarker(edit, previous);
      if (!marker || resultMarker(edit, fresh) !== marker) return true;
      if (!edit.search && marker === 'saved' &&
          this.pending.some(other => other !== edit && other.before.app === fresh.app && other.text === edit.text)) return true;
      if (edit.search) searches.push({ query: edit.text, recordSearch: edit.recordSearch && !!edit.submitted });
      return false;
    });
    return searches;
  }

  blocksFinish(view: View, evidence?: Control) {
    return this.pending.some(edit => {
      if (edit.submitted) return true;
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
    return this.pending.find(edit => edit.search);
  }

  // A pending edit in another app must not hide the active form's guard.
  pendingSearchFor(app: string, query?: string) {
    return this.pending.find(edit => edit.search && edit.before.app === app &&
      (query === undefined || edit.text === query));
  }
}
