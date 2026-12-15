import { setTimeout as sleep } from 'node:timers/promises';

export type ModelProfile = { id: string; allowsImages?: boolean; config: ReturnType<typeof modelConfig> };

const deepseek = 'https://api.deepseek.com';
const maxReplyTokens = 1536;
export function modelConfig(
  options: { baseURL?: string; model?: string; apiKeyEnv?: string; contextTokens?: number },
  env = process.env,
) {
  const base = new URL(options.baseURL ?? deepseek);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
  )
    throw new Error('Model endpoint requires HTTPS or loopback HTTP');
  const baseURL = base.href.replace(/\/$/, '');
  const keyEnv = options.apiKeyEnv ?? (baseURL === deepseek ? 'DEEPSEEK_API_KEY' : undefined);
  if (keyEnv && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv) || !env[keyEnv]))
    throw new Error('Missing model credential environment variable: ' + keyEnv);
  const model = options.model ?? 'deepseek-flash';
  if (!model.trim()) throw new Error('Empty model ID');
  const { contextTokens } = options;
  if (contextTokens !== undefined && (!Number.isSafeInteger(contextTokens) || contextTokens <= maxReplyTokens))
    throw new Error('Invalid model context size');
  return { model, baseURL, keyEnv, key: keyEnv ? env[keyEnv] : undefined,
    ...(contextTokens === undefined ? {} : { contextTokens }) };
}

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };
export interface Reply {
  role: 'assistant';
  content: string | null;
  reasoning_content?: string;
  tool_calls: Call[];
}
type Message =
  | Reply
  | { role: 'user' | 'system'; content: string }
  | {
      role: 'user';
      content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
    }
  | { role: 'tool'; content: string; tool_call_id: string };
export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<
        string,
        | { type: 'string'; enum?: string[]; maxLength?: number; pattern?: string }
        | { type: 'number'; minimum: 0; maximum: 1 }
      >;
      required: string[];
      additionalProperties: false;
    };
  };
}
export interface Decide {
  (messages: Message[], tools: Tool[], deadline: number, count: () => void): Promise<Reply>;
  contextBytes?: number;
}

export type PromptImage = { url: string; text: string; width: number; height: number };

function imageMessage(text: string, url: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text }, { type: 'image_url', image_url: { url } }],
  };
}

// Charge for the image at model resolution, not the base64 transport encoding.
// Tile cost is a host-side estimate. The endpoint controls actual tokenization.
function prompt(system: string, current: object, tools: Tool[], image?: PromptImage) {
  const first: Message = { role: 'system', content: system };
  const last: Message = { role: 'user', content: JSON.stringify(current) };
  const messages: Message[] = [first, last];
  let vision = 0;
  if (image) {
    messages.push(imageMessage(image.text, ''));
    const tiles = Math.ceil(image.width / 512) * Math.ceil(image.height / 512);
    vision = (128 + tiles * 256) * 3;
  }
  return { first, last, bytes: Buffer.byteLength(JSON.stringify([messages, tools])) + vision };
}

export function promptBytes(system: string, current: object, tools: Tool[], image?: PromptImage) {
  return prompt(system, current, tools, image).bytes;
}

// Keep assistant calls, reasoning, and their tool results as one group when pruning.
export function messagesFor(
  system: string,
  history: Message[][],
  current: object,
  tools: Tool[],
  limit: number | { historyBytes: number } = 32000,
  image?: PromptImage,
) {
  const { first, last, bytes } = prompt(system, current, tools, image);
  let remaining = typeof limit === 'number'
    ? limit - bytes
    : limit.historyBytes;
  // Replacing a group's array brackets with a message separator saves one byte.
  const groupBytes = (group: Message[]) => Buffer.byteLength(JSON.stringify(group)) - 1;
  const latest = history.length ? groupBytes(history[history.length - 1]) : 0;
  if (typeof limit === 'number' && remaining < latest && 'dialogue' in current && Array.isArray(current.dialogue)) {
    // Prioritize the latest request and tool result over older dialogue nested in the user message.
    const turns = current.dialogue;
    let start = 0;
    while (remaining < latest && start < turns.length - 1) {
      remaining += Buffer.byteLength(JSON.stringify(JSON.stringify(turns[start++]))) - 1;
    }
    last.content = JSON.stringify({ ...current, dialogue: turns.slice(start) });
  }
  if (remaining < 0) throw new Error('CONTEXT_BUDGET');
  let start = history.length;
  while (start > 0) {
    remaining -= start === history.length ? latest : groupBytes(history[start - 1]);
    if (remaining < 0) break;
    start--;
  }
  history.splice(0, start);
  const messages = [first, ...history.flat(), last];
  if (image) messages.push(imageMessage(image.text, image.url));
  return messages;
}
export type History = Message[][];
export function remember(history: History, observation: object, reply: Reply, results: string[]) {
  history.push([
    { role: 'user', content: JSON.stringify(observation) },
    reply,
    ...reply.tool_calls.map((c, i) => ({
      role: 'tool' as const,
      tool_call_id: c.id,
      content: results[i],
    })),
  ]);
}
function parseReply(
  data: {
    error?: unknown;
    choices?: { finish_reason?: string; message?: Partial<Reply> & { refusal?: unknown } }[];
  } | null,
  allowText: boolean,
): Reply {
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  if (choice?.finish_reason === 'content_filter') throw new Error('MODEL_CONTENT_FILTERED');
  if (msg?.refusal) throw new Error('MODEL_REFUSED');
  if (
    data?.error ||
    (choice?.finish_reason && !['length', 'stop', 'tool_calls'].includes(choice.finish_reason))
  )
    throw new Error('MODEL_PROVIDER_ERROR');
  if (choice?.finish_reason === 'length') throw new Error('MODEL_REPLY_TRUNCATED');
  if (
    allowText &&
    choice?.finish_reason === 'stop' &&
    msg?.role === 'assistant' &&
    !msg.tool_calls?.length &&
    typeof msg.content === 'string' &&
    msg.content.trim()
  )
    return { role: 'assistant', content: msg.content.trim().slice(0, 2000), tool_calls: [] };
  if (
    !msg ||
    msg.role !== 'assistant' ||
    choice.finish_reason !== 'tool_calls' ||
    !Array.isArray(msg.tool_calls) ||
    !msg.tool_calls.length
  )
    throw new Error('MODEL_TOOL_CALL_REQUIRED');
  const ids = new Set<string>();
  for (const c of msg.tool_calls) {
    if (
      c?.type !== 'function' ||
      typeof c.id !== 'string' ||
      !c.id ||
      ids.has(c.id) ||
      typeof c.function?.name !== 'string' ||
      typeof c.function.arguments !== 'string'
    )
      throw new Error('MODEL_INVALID_TOOL_CALL');
    ids.add(c.id);
  }
  return {
    role: 'assistant',
    content: typeof msg.content === 'string' ? msg.content : null,
    ...(typeof msg.reasoning_content === 'string' ? { reasoning_content: msg.reasoning_content } : {}),
    tool_calls: msg.tool_calls,
  };
}
export function chatClient(
  config: ReturnType<typeof modelConfig> & { requestTimeoutMs?: number | ((bytes: number) => number); maxRetries?: number },
  transport: typeof fetch = fetch,
  onServedModel?: (model: string) => void,
  cancellation?: AbortSignal,
  allowText = false,
): Decide {
  const maxRetries = config.maxRetries ?? 2;
  const decide: Decide = async (messages, tools, deadline, count) => {
    const body = JSON.stringify({
      model: config.model,
      messages,
      tools,
      stream: false,
      max_tokens: maxReplyTokens,
    });
    const requestTimeoutMs = typeof config.requestTimeoutMs === 'function'
      ? config.requestTimeoutMs(Buffer.byteLength(body)) : config.requestTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('TIME_BUDGET');
      if (cancellation?.aborted) throw new Error('CANCELLED');
      const timeoutMs = Math.min(remaining, requestTimeoutMs ?? remaining);
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
      let res: Response | undefined;
      let payload: string | undefined;
      count();
      try {
        res = await transport(config.baseURL + '/chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal,
          body,
          headers: {
            'Content-Type': 'application/json',
            ...(config.key ? { Authorization: 'Bearer ' + config.key } : {}),
          },
        });
        if (res.ok) payload = await res.text();
        else await res.body?.cancel();
      } catch {
        if (cancellation?.aborted) throw new Error('CANCELLED');
        if (Date.now() >= deadline || (timeout.aborted && timeoutMs === remaining))
          throw new Error('TIME_BUDGET');
        res = undefined;
      }
      if (payload !== undefined) {
        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          throw new Error('MODEL_INVALID_JSON');
        }
        const reply = parseReply(parsed, allowText);
        if (typeof parsed.model === 'string' && /^[a-zA-Z0-9._:/-]{1,160}$/.test(parsed.model))
          onServedModel?.(parsed.model);
        return reply;
      }
      const retry = !res || [429, 500, 502, 503, 504].includes(res.status);
      if (!retry || attempt >= maxRetries) {
        if (res) throw new Error('MODEL_HTTP_' + res.status);
        throw new Error(timeout.aborted ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_NETWORK_ERROR');
      }
      const header = res?.headers.get('retry-after');
      let delay = 300 * 2 ** attempt;
      if (header) {
        const ms = /^\d+(\.\d+)?$/.test(header)
          ? Number(header) * 1000
          : Date.parse(header) - Date.now();
        if (Number.isFinite(ms)) delay = Math.max(0, ms);
      }
      if (Date.now() + delay >= deadline) throw new Error('TIME_BUDGET');
      try {
        await sleep(delay, undefined, { signal: cancellation });
      } catch {
        throw new Error('CANCELLED');
      }
    }
  };
  // Estimate text at three UTF-8 bytes per token. The provider applies its own tokenizer.
  if (config.contextTokens) decide.contextBytes = (config.contextTokens - maxReplyTokens) * 3;
  return decide;
}
