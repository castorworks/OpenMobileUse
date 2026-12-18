import type { Decide, Message, Reply, Tool } from '../loop/protocol.js';
import { setTimeout as sleep } from 'node:timers/promises';

export type ModelProfile = { id: string; allowsImages?: boolean; config: ReturnType<typeof modelConfig> };

const deepseek = 'https://api.deepseek.com';
const maxReplyTokens = 1536;
const recoveryReplyTokens = 2 * maxReplyTokens;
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

// Preserve the original imports for existing model clients.
export type { Decide, PromptImage, Reply, Tool } from '../loop/protocol.js';
export { messagesFor, promptBytes, remember, historyGroupBytes, type History } from '../loop/context.js';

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
// For chat the current short observation ID is already in the user input.
// Keep it required on the wire without changing every tool's declaration at
// each new observation. The turn still validates the exact host-side enum.
function chatToolSchemas(tools: Tool[]) {
  return tools.map(tool => {
    const fn = tool.function;
    const schema = fn.parameters;
    if (!schema?.properties.observationId) return tool;
    const properties = { ...schema.properties, observationId: { type: 'string' as const } };
    return { ...tool, function: { ...fn, parameters: { ...schema, properties } } };
  });
}

// Spend only the unused part of this observation's input allowance. Images
// arrive here without the tile dimensions used by the prompt budgeter.
function recoveryBudget(messages: Message[], tools: Tool[], contextBytes?: number) {
  if (contextBytes === undefined) return recoveryReplyTokens;
  if (messages.some(m => Array.isArray(m.content))) return maxReplyTokens;
  const spare = contextBytes - Buffer.byteLength(JSON.stringify([messages, tools]));
  return Math.min(recoveryReplyTokens, maxReplyTokens + Math.max(0, Math.floor(spare / 3)));
}

export function chatClient(
  config: ReturnType<typeof modelConfig> & { requestTimeoutMs?: number | ((bytes: number) => number); maxRetries?: number },
  transport: typeof fetch = fetch,
  onServedModel?: (model: string) => void,
  cancellation?: AbortSignal,
  allowText = false,
): Decide {
  const maxRetries = config.maxRetries ?? 2;
  let truncated = false;
  // A provider cooldown also applies to the next fresh observation when
  // the transport has exhausted its own retries.
  let retryAt = 0;
  const decide: Decide = async (messages, tools, deadline, count, options) => {
    // The host reobserves the phone before retrying. Never retry a truncated
    // action here or add it to history, even if its arguments look complete.
    const maxTokens = truncated ? recoveryBudget(messages, tools, decide.contextBytes) : maxReplyTokens;
    truncated = false;
    const body = JSON.stringify({
      model: config.model,
      messages,
      tools: options?.observationIdInInput ? chatToolSchemas(tools) : tools,
      stream: false,
      max_tokens: maxTokens,
    });
    const requestTimeoutMs = typeof config.requestTimeoutMs === 'function'
      ? config.requestTimeoutMs(Buffer.byteLength(body)) : config.requestTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      while (retryAt > Date.now() && Date.now() < deadline) {
        try {
          await sleep(Math.min(retryAt, deadline) - Date.now(), undefined, { signal: cancellation });
        } catch {
          throw new Error('CANCELLED');
        }
      }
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
        let reply: Reply;
        try {
          reply = parseReply(parsed, allowText);
        } catch (error) {
          truncated = error instanceof Error && error.message === 'MODEL_REPLY_TRUNCATED';
          throw error;
        }
        if (typeof parsed.model === 'string' && /^[a-zA-Z0-9._:/-]{1,160}$/.test(parsed.model))
          onServedModel?.(parsed.model);
        return reply;
      }
      const retry = !res || [429, 500, 502, 503, 504].includes(res.status);
      const header = retry && res?.headers.get('retry-after');
      let delay = attempt < maxRetries ? 300 * 2 ** attempt : 0;
      if (header) {
        const ms = /^\d+(\.\d+)?$/.test(header)
          ? Number(header) * 1000
          : Date.parse(header) - Date.now();
        if (Number.isFinite(ms)) delay = Math.max(0, ms);
      }
      if (retry) retryAt = Date.now() + delay;
      if (!retry || attempt >= maxRetries) {
        if (res) throw new Error('MODEL_HTTP_' + res.status);
        throw new Error(timeout.aborted ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_NETWORK_ERROR');
      }
    }
  };
  // Estimate text at three UTF-8 bytes per token. The provider applies its own tokenizer.
  if (config.contextTokens) decide.contextBytes = (config.contextTokens - maxReplyTokens) * 3;
  return decide;
}
