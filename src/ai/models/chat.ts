import type { Decide, Message, ModelUsage, Reply, Tool } from '../loop/protocol.js';
import { requestBytes } from '../loop/context.js';
import { bindChatModel, type Completion, type LangChainConfig } from './langchain.js';
import type { RequestTimeout } from './transport.js';

export type ModelProfile = {
  id: string;
  allowsImages?: boolean;
  locatorProfile?: string;
  locatorFormat?: 'point-1000';
  config: ReturnType<typeof modelConfig> | LangChainConfig;
};

const deepseek = 'https://api.deepseek.com';
const maxReplyTokens = 1536;
export const modelInputBytes = (contextTokens: number) => (contextTokens - maxReplyTokens) * 3;
const recoveryReplyTokens = 2 * maxReplyTokens;
const reviewReplyTokens = 4096;
const documentReplyTokens = 4096;
type TextMode = boolean | 'document';

// Reserve decoding time for the extra tokens requested after a length stop.
// Both transports still cap each attempt at the turn's remaining deadline.
export function chatRequestTimeout(configuredContext: boolean) {
  return (bytes: number, maxTokens: number, timedOut = false) => {
    const normal = configuredContext ? Math.max(15_000, Math.ceil(bytes / 20)) : 15_000;
    // A slow decode should not hit the same short cutoff on every attempt.
    // Applies only to the current request, bounded by the original deadline.
    return normal + (timedOut ? 15_000 : 0) + Math.ceil(15_000 * Math.max(0, maxTokens - maxReplyTokens) / maxReplyTokens);
  };
}

function checkContextSize(tokens?: number) {
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens <= maxReplyTokens))
    throw Error('Invalid model context size');
}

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
  checkContextSize(contextTokens);
  return { model, baseURL, keyEnv, key: keyEnv ? env[keyEnv] : undefined,
    ...(contextTokens === undefined ? {} : { contextTokens }) };
}

// Preserve the original imports for existing model clients.
export type { Decide, ModelUsage, PromptImage, Reply, Tool } from '../loop/protocol.js';
export { messagesFor, promptBytes, remember, historyGroupBytes, type History } from '../loop/context.js';

function parseReply(
  data: Completion | null,
  allowText: TextMode,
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
  ) {
    // Documents have their own byte limit and must be validated in full.
    const text = msg.content.trim();
    return { role: 'assistant', content: allowText === 'document' ? text : text.slice(0, 2000), tool_calls: [] };
  }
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
// from outside the prompt builder have no reliable tile count.
function replyBudget(messages: Message[], tools: Tool[], limit: number, contextBytes?: number) {
  if (contextBytes === undefined) return limit;
  const used = requestBytes(messages, tools);
  if (used === undefined) return maxReplyTokens;
  const spare = contextBytes - used;
  return Math.min(limit, maxReplyTokens + Math.max(0, Math.floor(spare / 3)));
}

export function chatClient(
  config: ModelProfile['config'] & { requestTimeoutMs?: RequestTimeout; maxRetries?: number },
  transport: typeof fetch = fetch,
  onServedModel?: (model: string) => void,
  cancellation?: AbortSignal,
  allowText: TextMode = false,
  onUsage?: (usage: ModelUsage) => void,
): Decide {
  checkContextSize(config.contextTokens);
  const invoke = bindChatModel(config, transport, onUsage);
  let truncated = false;
  const decide: Decide = async (messages, tools, deadline, count, options) => {
    // The host reobserves the phone before retrying. Never retry a truncated
    // action here or add it to history, even if its arguments look complete.
    const review = options?.reviewAttempt;
    const limit = review ? reviewReplyTokens * review :
      allowText === 'document' ? documentReplyTokens : truncated ? recoveryReplyTokens : maxReplyTokens;
    const maxTokens = limit === maxReplyTokens ? limit : replyBudget(messages, tools, limit, decide.contextBytes);
    if (!review) truncated = false;
    const schemas = allowText && !tools.length ? undefined
      : options?.observationIdInInput ? chatToolSchemas(tools) : tools;
    const result = await invoke(messages, { tools: schemas, maxTokens, signal: cancellation, deadline, count });
    let reply: Reply;
    try {
      reply = parseReply(result, allowText);
    } catch (error) {
      if (!review) truncated = error instanceof Error && error.message === 'MODEL_REPLY_TRUNCATED';
      throw error;
    }
    if (typeof result.model === 'string' && /^[a-zA-Z0-9._:/-]{1,160}$/.test(result.model))
      onServedModel?.(result.model);
    return reply;
  };
  // Estimate text at three UTF-8 bytes per token. The provider applies its own tokenizer.
  if (config.contextTokens) decide.contextBytes = modelInputBytes(config.contextTokens);
  return decide;
}
