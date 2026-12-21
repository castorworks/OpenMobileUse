import { AgentTurn } from '../loop/turn.js';
import type { Decide } from '../loop/protocol.js';
import { tool } from '../tools/definitions.js';
import { isRetiredInvocation, localOperation } from './local.js';
import { ActionIntent } from '../../execution/intent.js';
import { singleSwipeRequest } from '../../features/video/single-swipe.js';
import { reason } from '../../execution/observation.js';
import type { Checkpoint } from './continuation.js';
import { quantity, requestsItemFields, type RankedSearch } from './item-request.js';
import { replyHint } from './prompts.js';
import { retryableModelError, retryDelay } from './retry.js';

const instructions = [
  'Extract the task expressed by the user in message. Call exactly one tool with the supplied observationId.',
  'Use ranked_search only if it covers the entire request: search a named app for a literal query and read',
  'the names or titles of the first N results in their original order. Scrolling to read more is supported.',
  'The user may allow screenshots as a reading method. Never supply results, device actions or invented defaults.',
  'Copy app and query verbatim from the message without surrounding quotes. Convert the explicit count to an integer.',
  'Use format json for a JSON list of strings and text for ordinary names.',
  'Use other_task for missing or ambiguous information, filters, reordering, extra fields, screenshot delivery,',
  'restrictions on navigation, additional actions or any task outside this exact capability.',
].join(' ');

type Extraction = {
  modelCalls: number;
  collection?: RankedSearch;
  reason?: string;
};

// The model chooses the count. Verify it against the original message
// independently of word order, app, search verb or type of result.
function counts(message: string) {
  const candidates = new Set<number>();
  const tokens = /\d+(?:\.\d+)?|(?!一下)[一二两三四五六七八九十百]+|\b[a-z]+\b/g;
  for (const [token] of message.normalize('NFKC').toLowerCase().matchAll(tokens)) {
    const n = quantity(token);
    if (n >= 1 && n <= 100) candidates.add(n);
  }
  return [...candidates];
}

const quotes = /「([^」]*)」|“([^”]*)”|『([^』]*)』|"([^"]*)"|(?<!\w)'([^']*)'/gu;

function grounded(message: string, { app, query, limit, format }: RankedSearch) {
  // Check distinct source spans. A number inside an app name or query
  // cannot authorize reading that many results.
  if ([app, query].some(s => !s || s.trim() !== s || /[\x00-\x1f\x7f\u2028\u2029]/u.test(s))) return false;
  // Quoted terms must survive intact, including any command-like text inside.
  for (const match of message.matchAll(quotes)) {
    const literal = match.slice(1).find(s => s !== undefined);
    if (literal && literal !== query && literal !== app && (literal.includes(query) || literal.includes(app))) return false;
  }
  const [longer, shorter] = app.length >= query.length ? [app, query] : [query, app];
  if (!message.includes(longer)) return false;
  const rest = message.replace(longer, '\0');
  if (!rest.includes(shorter)) return false;
  const request = rest.replace(shorter, '\0').normalize('NFKC').toLowerCase();
  if (!counts(request).includes(limit) || (request.includes('json') && format !== 'json')) return false;
  // Reject lossy projections even if a provider ignored the tool instructions.
  return !requestsItemFields(request) &&
    !/筛选|排序|跳过|排除|营业中|返回桌面|回到桌面|\b(?:filter|sort|skip|exclude|go home)\b/.test(request);
}

export async function extractChatTask(
  message: string, previous: Checkpoint | undefined, decide: Decide | undefined,
  deadline: number, check: () => void, planning: () => void, signal = new AbortController().signal,
): Promise<Extraction> {
  signal.throwIfAborted();
  // A preflight lock saves only the original request. All other resumptions
  // must keep the task that was verified before pausing.
  const skip = { modelCalls: 0 };
  if (!decide || previous?.collection || previous?.goals || previous?.review ||
      previous?.lastAction) return skip;
  const request = previous?.request ?? message;
  if (isRetiredInvocation(request) || localOperation(request) || singleSwipeRequest(request)) return skip;
  if (!counts(request).length) return skip;
  if (!ActionIntent.allowsSearchPlan(request)) return skip;
  // An app-wide list of titles cannot express a channel or a request for
  // each result's topic. Keep the full instruction in the interactive turn.
  if (/视频号|(?:条|项|个|视频|结果)\s*的?\s*主题/u.test(request.replace(quotes, ''))) return skip;

  const id = 'plan';
  const search = tool(id, 'ranked_search', 'Collect the first N search result names in one app.', {
    format: ['json', 'text'],
  });
  const schema = search.function.parameters;
  schema.properties.app = { type: 'string', maxLength: 100 };
  schema.properties.query = { type: 'string', maxLength: 200 };
  schema.properties.limit = { type: 'integer', minimum: 1, maximum: 100 };
  schema.required.push('app', 'query', 'limit');
  const tools = [search, tool(id, 'other_task', 'Keep the complete request for ordinary interactive execution.')];
  const ready = () => {
    signal.throwIfAborted();
    check();
    if (Date.now() >= deadline) throw Error('TIME_BUDGET');
  };
  let modelCalls = 0;
  let issue: string | undefined;
  planning();
  for (let attempt = 0; ; attempt++) {
    // Start with a clean history so rejected arguments, model prose and
    // fabricated commands cannot become context for a later extraction.
    const turn = new AgentTurn(decide, deadline, ready);
    const hint = issue === 'TASK_PLAN_UNVERIFIED'
      ? 'The previous plan did not match the message or schema. Check the exact app, query, count, format and all constraints again.'
      : replyHint(issue);
    let decision;
    try {
      if (attempt) await retryDelay(attempt, deadline, signal);
      decision = await turn.next({
        instructions: hint ? instructions + ' ' + hint : instructions,
        input: { observationId: id, message: request }, tools,
      });
    } catch (error) {
      modelCalls += turn.modelCalls;
      // The service timer can interrupt a request or its backoff. Preserve
      // the count on expiry, and let a user cancellation stop the worker.
      try {
        ready();
      } catch (guard) {
        if (['RUN_TIMEOUT', 'TIME_BUDGET'].includes(reason(guard))) return { reason: 'TIME_BUDGET', modelCalls };
        throw guard;
      }
      issue = reason(error);
      if (issue === 'CANCELLED') throw error;
      if (issue === 'RUN_TIMEOUT') return { reason: 'TIME_BUDGET', modelCalls };
      if (!retryableModelError(issue)) return { reason: issue, modelCalls };
      continue;
    }
    modelCalls += turn.modelCalls;
    if (!decision.rejected) {
      if (decision.name === 'other_task') return { modelCalls };
      const { app, query, limit, format } = decision.args;
      const collection = { app, query, limit, format };
      if (grounded(request, collection)) return { collection, modelCalls };
    }
    issue = 'TASK_PLAN_UNVERIFIED';
  }
}
