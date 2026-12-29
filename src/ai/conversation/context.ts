import { defaultConversationBytes as defaultContextBytes, historyGroupBytes, messagesFor, promptBytes, type History } from '../loop/context.js';
import type { PromptImage, Tool } from '../loop/protocol.js';
import type { StepSummary } from '../loop/turn.js';
import type { ToolArguments } from '../tools/definitions.js';
import { conversationPrompt } from './prompts.js';
import { subjectKind } from './fresh-content.js';
import type { screenControls } from './perception.js';
import type { Point } from '../../execution/step-model.js';

type Evidence = {
  controls: ReturnType<typeof screenControls>['controls'];
  newLabelRefs?: string[];
  freshNativeRefs?: string[];
  freshContentRefs?: string[];
  freshAuthorRefs?: string[];
  screenText: (Point & { ref: string; text: string; source?: string })[];
  visualIconCenters?: Point[];
};
export type ConversationGuide = { id: string; version: number; name: string; markdown: string };
type Context = {
  platform?: string; dialogue: { user: string }[]; savedNotes: string[];
  guidance?: Pick<ConversationGuide, 'name' | 'markdown'>;
};

// Rank the host's fresh, fully visible native readings. A newly appearing
// label may also be a counter, a filter, a timestamp or a toolbar action.
function readingHints<T extends Evidence>(screen: T): T {
  if (!screen.freshNativeRefs) return screen;
  const fresh = new Set(screen.freshNativeRefs);
  const content: string[] = [], authors: string[] = [];
  const candidates = screen.controls.filter(c => fresh.has(c.ref) && !c.editable && c.checked === undefined)
    .sort((a, b) => (a.y ?? 1) - (b.y ?? 1) || (a.x ?? 1) - (b.x ?? 1));
  for (const c of candidates) {
    const kind = subjectKind(c.label, c.id, c.role);
    if (kind === 'body' || kind === 'title') content.push(c.ref);
    if (kind === 'author') authors.push(c.ref);
  }
  return { ...screen, freshNativeRefs: undefined, freshContentRefs: content.length ? content.slice(0, 8) : undefined,
    freshAuthorRefs: authors.length ? authors.slice(0, 8) : undefined };
}

// A ref removed from the observation must disappear from both the provider's
// tool schema and the decoder that authorizes actions on the host.
function restrictTools(tools: Tool[], visible: Set<string>) {
  return tools.flatMap(tool => {
    const fn = tool.function;
    const { properties } = fn.parameters;
    const field = properties.target ? 'target' : 'evidence';
    const schema = properties[field];
    if (schema?.type !== 'string' || !schema.enum) return [tool];
    const values = schema.enum.filter(ref => ref === 'foreground' || visible.has(ref));
    if (!values.length) return [];
    const scoped = { ...properties, [field]: { ...schema, enum: values } };
    for (const [name, arg] of Object.entries(properties)) {
      if (arg.type !== 'array' || !('uniqueItems' in arg)) continue;
      const refs = arg.items.enum.filter(ref => visible.has(ref));
      if (refs.length) scoped[name] = { ...arg, items: { ...arg.items, enum: refs } };
      else delete scoped[name];
    }
    return [{ ...tool, function: { ...fn, parameters: { ...fn.parameters, properties: scoped } } }];
  });
}

// Prefer direct matches and fresh evidence. Interleave the other sources so
// even a long native tree leaves room for OCR, icon hints and recent notes.
function priorities(screen: Evidence, context: Context) {
  const request = context.dialogue.at(-1)?.user.toLowerCase() ?? '';
  const matches = (label: string) => label.length > 1 && request.includes(label.toLowerCase());
  const fresh = new Set(screen.newLabelRefs);
  const content = new Set(screen.freshContentRefs);
  const authors = new Set(screen.freshAuthorRefs);
  return [
    ...screen.controls.map((c, i) => ({
      key: c.ref,
      rank: c.editable && c.focused ? -4 : content.has(c.ref) ? -3.5 :
        c.atVisualTarget || matches(c.label) || matches(c.id) ? -3 : authors.has(c.ref) ? -2 :
        c.editable || fresh.has(c.ref) ? -1 : i,
    })),
    ...screen.screenText.map((line, i) => ({ key: line.ref, rank: line.source === 'located' ? -5 : matches(line.text) ? -3 : i })),
    ...(screen.visualIconCenters ?? []).map((_, i) => ({ key: 'icon' + i, rank: i * 3 })),
    ...context.savedNotes.map((_, i, notes) => ({ key: 'note' + i, rank: notes.length - i - 2 })),
  ].sort((a, b) => a.rank - b.rank);
}

// Bound reference text independently of the live screen. Keep the beginning
// and the final verification notes, marking the gap even for a single long line.
function guideExcerpt({ name, markdown }: NonNullable<Context['guidance']>, limit = defaultContextBytes) {
  const bytes = Buffer.from(markdown);
  const cap = Math.min(16 * 1024, Math.floor(limit / 5));
  if (bytes.length <= cap) return { name, markdown };
  const head = Math.floor(cap * 0.7);
  let tail = bytes.length - (cap - head);
  while (tail < bytes.length && (bytes[tail] & 0xc0) === 0x80) tail++;
  const opening = new TextDecoder().decode(bytes.subarray(0, head), { stream: true });
  return { name, markdown: opening + '\n[…]\n' + bytes.toString('utf8', tail), truncated: true };
}

// A large context can retain many turns without copying every old UI tree
// into every later request. The cap applies only to unprojected observations,
// never to the current screen, cited controls, reasoning or tool receipts.
const maxFullHistoryScreenBytes = 4096;

// Keep small text observations byte-for-byte. A guide is transient,
// and a dense old page must not crowd out its own receipt. Reuse only the
// host-validated refs when projecting a compact historical observation.
function historyProjection(input: object, screen: Evidence, limit = defaultContextBytes) {
  const plain = 'guidance' in input ? screen : input;
  if (Buffer.byteLength(JSON.stringify(plain)) < Math.min(limit / 8, maxFullHistoryScreenBytes)) return () => plain;
  return ({ target, evidence, also, details, reviews }: ToolArguments) => {
    const refs = new Set([target, evidence, ...(also ?? []), ...(details ?? []), ...(reviews ?? [])]);
    return {
      ...screen,
      controls: screen.controls.filter(c => refs.has(c.ref)),
      newLabelRefs: screen.newLabelRefs?.filter(ref => refs.has(ref)),
      freshContentRefs: screen.freshContentRefs?.filter(ref => refs.has(ref)),
      freshAuthorRefs: screen.freshAuthorRefs?.filter(ref => refs.has(ref)),
      screenText: screen.screenText.filter(c => refs.has(c.ref)),
      visualIconCenters: undefined,
      contextTrimmed: true,
    };
  };
}

export function conversationContext<T extends Evidence & { observationId: string }, C extends Context>(
  screen: T, context: C, tools: Tool[], history: History, limit?: number, image?: PromptImage,
  previous?: StepSummary,
) {
  const metadata = context.guidance ? { ...context, guidance: guideExcerpt(context.guidance, limit) } : context;
  const visible = readingHints(screen);
  let prompt = buildContext(visible, metadata, tools, history, limit, image);
  if (previous && !history.length) {
    // The last exchange (possibly including long reasoning) was evicted.
    // Rebudget the receipt as data, never as an orphan role=tool message.
    prompt = buildContext(visible, { ...metadata, previousStep: previous }, tools, history, limit, image);
  }
  return { ...prompt, options: { observationIdInInput: true } };
}

function buildContext<T extends Evidence, C extends Context>(
  screen: T, context: C, tools: Tool[], history: History, configuredLimit?: number, image?: PromptImage,
) {
  const limit = configuredLimit ?? defaultContextBytes;
  const budget = configuredLimit ?? { totalBytes: limit, historyBytes: 64_000 };
  const { dialogue, platform, ...state } = context;
  const goal = { dialogue, platform };
  const latestGoal = { dialogue: dialogue.slice(-1), platform };
  const full = { ...state, ...screen };
  const system = conversationPrompt({ ...full, dialogue }, tools);
  function assemble(policy: string, input: object, visible: T, scoped: Tool[]) {
    const messages = messagesFor(policy, history, input, scoped, budget, image, goal);
    return { messages, tools: scoped, screen: visible, historyInput: historyProjection(input, visible, limit) };
  }
  const last = history.at(-1);
  // A follow-up such as "continue" needs the preceding dialogue turn as
  // well as the latest complete tool exchange. Count escaped user JSON.
  const priorTurn = context.dialogue.at(-2);
  const priorBytes = priorTurn ? Buffer.byteLength(JSON.stringify(JSON.stringify(priorTurn))) - 1 : 0;
  const reserve = Math.min(Math.floor(limit / 3), priorBytes + (last ? historyGroupBytes(last) : 0));
  const fullBytes = promptBytes(system, full, tools, image, latestGoal);
  if (fullBytes <= limit - reserve) return assemble(system, full, screen, tools);

  const ranked = priorities(screen, context);
  let offered = tools;
  function project(count: number) {
    const keep = new Set(ranked.slice(0, count).map(item => item.key));
    const visible = {
      ...screen,
      controls: screen.controls.filter(c => keep.has(c.ref)),
      newLabelRefs: screen.newLabelRefs?.filter(ref => keep.has(ref)),
      freshContentRefs: screen.freshContentRefs?.filter(ref => keep.has(ref)),
      freshAuthorRefs: screen.freshAuthorRefs?.filter(ref => keep.has(ref)),
      screenText: screen.screenText.filter(c => keep.has(c.ref)),
      visualIconCenters: screen.visualIconCenters?.filter((_, i) => keep.has('icon' + i)),
    };
    const savedNotes = context.savedNotes.filter((_, i) => keep.has('note' + i));
    const input = { ...state, ...visible, savedNotes, contextTrimmed: true };
    const scoped = restrictTools(offered, keep);
    return { screen: visible, tools: scoped, input, system: conversationPrompt({ ...input, dialogue }, scoped, true) };
  }

  // Include the actual escaped JSON and linked enums, while retaining whole
  // observation/assistant/tool groups in whatever budget remains.
  function size(candidate: ReturnType<typeof project>) {
    return promptBytes(candidate.system, candidate.input, candidate.tools, image, latestGoal);
  }
  // The optional note tools repeat the live refs in several enums. Prefer
  // a few more observations over those tools on very small context windows.
  const firstRows = Math.min(6, ranked.length);
  if (fullBytes > limit && size(project(firstRows)) > limit)
    offered = tools.filter(t => t.function.name !== 'plan_goal');
  if (fullBytes > limit && size(project(firstRows)) > limit) {
    offered = offered.filter(t => !['save_finding', 'save_item'].includes(t.function.name));
    // Retain the validation schema and live targets before optional prose.
    if (size(project(firstRows)) > limit) {
      const short: Record<string, string> = {
        tap: 'Tap a live ref.', input_text: 'Replace text without submitting.', wait: 'Wait.',
        finish: 'Cite proof.', stop_task: 'Report failure.', launch_app: 'Open settings or an app ID.',
        swipe: 'Up shows lower rows.', locate: 'Find by function.', inspect_screen: 'View screenshot.',
        verified_search: 'Enter and submit query.', read_screen_text: 'Read via OCR.',
      };
      offered = offered.map(({ function: fn, type }) => ({
        type, function: { ...fn, description: short[fn.name] ?? fn.description },
      }));
    }
  }
  // Leave room for the live evidence alongside guidance.
  let low = context.guidance ? firstRows : Math.min(1, ranked.length);
  const minimum = size(project(low));
  // A short page can be smaller than its annotated "trimmed" variant.
  if (fullBytes <= limit && minimum >= fullBytes)
    return assemble(system, full, screen, tools);
  if (minimum > limit) throw Error('CONTEXT_BUDGET');
  const target = Math.max(minimum, limit - reserve);
  let high = ranked.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (size(project(mid)) <= target) low = mid;
    else high = mid - 1;
  }
  const selected = project(low);
  return assemble(selected.system, selected.input, selected.screen, selected.tools);
}
