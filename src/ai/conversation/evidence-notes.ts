import type { Checkpoint } from './continuation.js';
import { nativeLabelPrefix } from './native-label.js';
import { subjectKind } from './fresh-content.js';
import { sensitiveText } from '../../execution/field-safety.js';
import { coveredLabels } from './collection-session.js';
import type { CollectedItem } from './item-collection.js';
import type { screenControls, inspectFrame } from './perception.js';
import { guardObservation, screenAvailable, type View } from '../../execution/step-model.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';

type Targets = ReturnType<typeof screenControls>['targets'];
type Lines = Awaited<ReturnType<typeof inspectFrame>>['screenText'];

export type SavedEvidence = {
  id: string;
  app: string;
  pageLabel?: string;
  afterAction?: number;
  observedAt: string;
  fields: { source: 'native' | 'ocr'; value: string; truncated?: true }[];
  detailCount?: number;
};

export function displayReading(entry: Pick<SavedEvidence, 'fields'>) {
  return entry.fields.map(f => f.truncated ? f.value + '…' : f.value).join(' · ');
}

// Context for the reviewer, never a selector or a guarantee of page identity.
// Prefer a native heading, otherwise use the topmost passive text near the top.
export function pageLabel(view: View) {
  const candidates = view.controls.filter(c => !c.secret && !c.editable && !c.navigation && !c.card &&
    c.checked === undefined && c.labels[0]?.trim() && c.labels[0].length <= 80 &&
    c.bounds.y >= 0 && c.bounds.y < view.height * 0.18 &&
    /Text(View)?$|Heading$|Title$/i.test(c.role) && c.clickable !== true);
  // Row labels frequently end in ".title". A scrolled row can overlap the
  // navigation bar, so prefer an actual heading inside its bounds.
  const bars = view.controls.filter(c => /(?:TitleBar|Toolbar|NavigationBar)$/i.test(c.role) &&
    c.bounds.y >= 0 && c.bounds.y < view.height * 0.18);
  const inBar = candidates.filter(({ bounds: b }) => bars.some(({ bounds: r }) =>
    b.x >= r.x && b.x + b.width <= r.x + r.width && b.y >= r.y && b.y + b.height <= r.y + r.height));
  const pool = inBar.length ? inBar : candidates;
  const heading = pool.find(c => /Heading|Title/i.test(c.role) ||
    /(?:^|[/:_.-])(?:title[_-]?id|heading|page[_-]?title|toolbar[_-]?title)$/i.test(c.id));
  const first = pool.sort((a, b) => inBar.length ? b.bounds.height - a.bounds.height : a.bounds.y - b.bounds.y)[0];
  return (heading ?? first)?.labels[0].trim();
}

const key = (s: string) => s.normalize('NFKC').trim().toLowerCase();

// A final citation is singular, but the requested destination can have
// several landmarks. Expose only exact labels already in the user request.
export function requestedLabels(request: string, before: View, fresh: View) {
  if (before.visualFallback || fresh.visualFallback || before.app !== fresh.app ||
      before.window !== fresh.window || before.windowIdentity !== fresh.windowIdentity ||
      before.width !== fresh.width || before.height !== fresh.height || before.rotation !== fresh.rotation) return;
  const labels = (view: View) => {
    const found = new Set<string>();
    const covered = coveredLabels(view);
    for (const node of view.controls) {
      const label = node.labels[0]?.trim();
      if (!label || label.length < 2 || label.length > 80 || !request.includes(label) ||
          node.editable || node.secret || covered.has(node) || sensitiveText.test(label)) continue;
      const { x, y, width, height } = node.bounds;
      if (width > 0 && height > 0 && x >= 0 && y >= 0 && x + width <= view.width && y + height <= view.height)
        found.add(label);
    }
    return found;
  };
  const seen = labels(before);
  if (!seen.size) return;
  const verified = [...labels(fresh)].filter(label => seen.has(label)).slice(0, 12);
  if (verified.length) return verified;
}
type Reading = ReturnType<EvidenceNotes['read']>;

// Only combine a subset and a superset from the same context. Never splice
// unrelated details of two same-named rows together or drop conflicting data.
function covers(a: string[], countA: number | undefined, b: string[], countB: number | undefined) {
  if (key(a[0]) !== key(b[0])) return false;
  if (countB === undefined) return true;
  if (countA === undefined) return false;
  const details = a.slice(1, 1 + countA).map(key);
  const reviews = a.slice(1 + countA).map(key);
  return b.slice(1, 1 + countB).every(v => details.includes(key(v))) &&
    b.slice(1 + countB).every(v => reviews.includes(key(v)));
}

// The model decides which evidence belongs together. Store only values read
// from checked refs, without interpreting the request, ranking or formatting it.
export class EvidenceNotes {
  readonly notes: Set<string>;
  readonly items: CollectedItem[];
  readonly evidence: SavedEvidence[];

  constructor(previous?: Checkpoint) {
    this.notes = new Set(previous?.notes);
    this.items = [...previous?.items ?? []];
    // Legacy notes may contain model prose. Never promote them to verified facts.
    this.evidence = [...previous?.evidence ?? []];
    // Import earlier verified data, never the legacy plan or its actions.
    const saved = previous?.goals?.findings;
    if (saved && Array.isArray(saved.items)) {
      for (const item of saved.items) {
        if (!item?.title) continue;
        if ('details' in item && Array.isArray(item.details) && Array.isArray(item.reviews))
          this.add([item.title, ...item.details, ...item.reviews], item.details.length);
        else if ('author' in item || 'likes' in item)
          this.notes.add([item.title, item.author, item.likes].filter(v => v != null).join(' · '));
        else this.notes.add(item.title);
      }
    }
  }

  snapshot() {
    return { notes: [...this.notes].slice(-100), ...(this.items.length ? { items: [...this.items] } : {}),
      ...(this.evidence.length ? { evidence: [...this.evidence] } : {}) };
  }

  // Preserve the raw key used for deduplication and checkpoint migration.
  promptNotes() {
    const marked = new Map<string, string>();
    for (const entry of this.evidence) {
      if (entry.fields.some(f => f.truncated))
        marked.set(entry.fields.map(f => f.value).join(' · '), displayReading(entry));
    }
    return [...this.notes].map(line => marked.get(line) ?? line);
  }

  read(identity: string, view: View, fresh: View, refs: string[], targets: Targets, lines: Lines,
    current?: Lines, details?: number) {
    const steps: RecordedStep[] = [];
    const raw = refs.map(ref => {
      const target = targets.get(ref);
      guardObservation(identity, view, { kind: 'check', selector: target?.selector }, screenAvailable)(fresh);
      if (target) {
        const { node, selector } = target;
        if (node.secret || node.editable || !node.labels[0]?.trim()) throw Error('INVALID_ARGUMENTS');
        steps.push(recordStep(fresh, { action: 'check', ...selector }, node));
        return node.labels[0].trim();
      }
      const line = lines.get(ref);
      if (!line || !current || ![...current.values()].some(v => v.text === line.text && v.x === line.x && v.y === line.y))
        throw Error('STALE_OBSERVATION');
      steps.push(recordStep(fresh, { action: 'checkScreenText', text: line.text }));
      return line.text;
    });
    // A container and its child may expose the same label via different refs.
    // Validate all refs first, then remove duplicates without shifting reviews into details.
    const seen = new Set<string>();
    const fields: SavedEvidence['fields'] = [];
    const checks: RecordedStep[] = [];
    let detailCount = details === undefined ? undefined : 0;
    raw.forEach((full, i) => {
      const native = targets.has(refs[i]);
      const value = native ? nativeLabelPrefix(full) : full;
      const normalized = key(value);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      fields.push({ source: native ? 'native' : 'ocr', value, ...(value !== full && { truncated: true }) });
      checks.push(steps[i]);
      if (detailCount !== undefined && i > 0 && i <= details!) detailCount++;
    });
    const label = pageLabel(fresh);
    const subject = targets.get(refs[0])?.node;
    return { steps: checks, values: fields.map(f => f.value), fields, detailCount, app: fresh.app, observedAt: new Date().toISOString(),
      subjectKind: subjectKind(raw[0], subject?.id, subject?.role),
      pageLabel: label && label === pageLabel(view) ? label : undefined };
  }

  save(reading: Reading, detailCount?: number, afterAction?: number) {
    if (this.verified(reading, detailCount)) return;
    const { app, fields, observedAt, values, pageLabel } = reading;
    const matches = this.evidence.filter(e => e.app === app && e.pageLabel === pageLabel &&
      covers(values, detailCount, e.fields.map(f => f.value), e.detailCount));
    const old = matches.length === 1 ? matches[0] : undefined;
    const entry = { id: old?.id ?? 'f' + (this.evidence.length + 1), app, fields, observedAt, detailCount,
      pageLabel, afterAction };
    if (old) {
      const prior = old.fields.map(f => f.value);
      this.evidence[this.evidence.indexOf(old)] = entry;
      this.notes.delete(prior.join(' · '));
      if (old.detailCount !== undefined && detailCount !== undefined) {
        const index = this.items.findIndex(item => item.title === prior[0] && item.details.length === old.detailCount &&
          [item.title, ...item.details, ...item.reviews].join(' · ') === prior.join(' · '));
        if (index >= 0) {
          this.items[index] = { title: values[0], details: values.slice(1, 1 + detailCount),
            reviews: values.slice(1 + detailCount) };
        }
      }
    } else this.evidence.push(entry);
    this.add(values, detailCount);
    this.notes.add(values.join(' · '));
    return entry.id;
  }

  verified(reading: Reading, detailCount?: number) {
    return this.evidence.some(e => e.app === reading.app && e.pageLabel === reading.pageLabel &&
      covers(e.fields.map(f => f.value), e.detailCount, reading.values, detailCount));
  }

  has(values: string[], detailCount?: number) {
    if (detailCount === undefined) return this.notes.has(values.join(' · '));
    return this.items.some(item => item.title === values[0] && item.details.length === detailCount &&
      item.reviews.length === values.length - 1 - detailCount &&
      item.details.every((text, i) => text === values[i + 1]) &&
      item.reviews.every((text, i) => text === values[detailCount + 1 + i]));
  }

  add(values: string[], detailCount?: number) {
    const line = values.join(' · ');
    if (this.has(values, detailCount)) return;
    this.notes.add(line);
    if (detailCount !== undefined) {
      this.items.push({ title: values[0], details: values.slice(1, detailCount + 1), reviews: values.slice(detailCount + 1) });
    }
  }
}
