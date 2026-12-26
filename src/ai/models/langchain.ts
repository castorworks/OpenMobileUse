import {
  AIMessage, HumanMessage, SystemMessage, ToolMessage, defaultToolCallParser, type BaseMessage,
} from '@langchain/core/messages';
import { Runnable, raceWithSignal, type RunnableConfig } from '@langchain/core/runnables';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { completionsTransport, type Endpoint, type RequestTimeout } from './transport.js';
import type { Message, ModelUsage, Reply, Tool } from '../loop/protocol.js';

function toChatMessage(input: Message): BaseMessage {
  switch (input.role) {
    case 'system': return new SystemMessage(input.content);
    case 'user': return new HumanMessage({ content: input.content });
    case 'tool': return new ToolMessage({ content: input.content, tool_call_id: input.tool_call_id });
    case 'assistant': return assistantMessage(input);
  }
}

// LangChain separates malformed calls from parsed calls. Keep the wire
// order and exact arguments for host validation and linked tool receipts.
function assistantMessage(reply: Reply) {
  const [tool_calls, invalid_tool_calls] = defaultToolCallParser(reply.tool_calls);
  const message = new AIMessage({
    content: reply.content ?? '', tool_calls, invalid_tool_calls,
    additional_kwargs: {
      ...(reply.reasoning_content !== undefined && { reasoning_content: reply.reasoning_content }),
      ...(reply.content === null && { nullContent: true }),
    },
  });
  message.additional_kwargs.tool_calls = reply.tool_calls;
  return message;
}

function assistantReply(message: AIMessage): Reply {
  const { reasoning_content, nullContent, tool_calls } = message.additional_kwargs;
  const calls = tool_calls ?? message.tool_calls?.map(call => ({
    type: 'function' as const, id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) },
  })) ?? [];
  return {
    role: 'assistant',
    content: nullContent ? null : typeof message.content === 'string' ? message.content : message.text,
    ...(typeof reasoning_content === 'string' && { reasoning_content }),
    tool_calls: calls.map(call => {
      if (!call?.id) throw Error('MODEL_INVALID_TOOL_CALL');
      return { ...call, id: call.id };
    }),
  };
}

function wireMessage(message: BaseMessage) {
  if (SystemMessage.isInstance(message)) return { role: 'system', content: message.content };
  if (HumanMessage.isInstance(message)) return { role: 'user', content: message.content };
  if (ToolMessage.isInstance(message))
    return { role: 'tool', content: message.content, tool_call_id: message.tool_call_id };
  if (AIMessage.isInstance(message)) return assistantReply(message);
  throw Error('MODEL_INVALID_MESSAGE');
}

export type LangChainConfig = { langChain: BaseChatModel; contextTokens?: number; keyEnv?: string };
type UsageListener = (usage: ModelUsage) => void;
type ProviderUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
  prompt_tokens_details?: { cached_tokens?: unknown };
};
export type Completion = {
  model?: unknown;
  usage?: ProviderUsage;
  error?: unknown;
  choices?: { finish_reason?: string; message?: Partial<Reply> & { refusal?: unknown } }[];
};

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Charge a response once, before validating its stop reason or tool calls.
// Construct the receipt explicitly so neither provider metadata nor message
// content reaches the usage observer.
function reportUsage(listener: UsageListener, usage: ProviderUsage, model: unknown, secret?: string) {
  const { prompt_tokens: promptTokens, completion_tokens: completionTokens,
    prompt_cache_miss_tokens: cacheMissTokens } = usage;
  if (!tokenCount(promptTokens) || !tokenCount(completionTokens)) return;
  const cachedTokens = tokenCount(usage.prompt_cache_hit_tokens)
    ? usage.prompt_cache_hit_tokens : usage.prompt_tokens_details?.cached_tokens;
  const receipt: ModelUsage = { promptTokens, completionTokens };
  if (tokenCount(cachedTokens)) receipt.cachedTokens = cachedTokens;
  if (tokenCount(cacheMissTokens)) receipt.cacheMissTokens = cacheMissTokens;
  if (typeof model === 'string' && /^[a-zA-Z0-9._:/-]{1,160}$/.test(model) &&
      !/^sk[-_]/i.test(model) && !(secret && model.includes(secret))) receipt.model = model;
  listener(receipt);
}

type CallOptions = RunnableConfig & {
  tools?: Tool[];
  maxTokens: number;
  deadline: number;
  count: () => void;
};

// Keep credentials in the transport closure. Using Runnable's direct
// invocation and per-turn bindings avoids automatic tracing callbacks
// that could otherwise receive phone images and conversation history.
class ChatCompletions extends Runnable<BaseMessage[], Completion, CallOptions> {
  lc_namespace = ['open_mobile_use', 'models'];

  constructor(private readonly model: string, private readonly send: ReturnType<typeof completionsTransport>) {
    super();
  }

  bindTools(tools: Tool[]) {
    return this.withConfig({ tools });
  }

  async invoke(messages: BaseMessage[], options: Partial<CallOptions> = {}): Promise<Completion> {
    if (!options.count || options.deadline === undefined || !options.maxTokens) throw Error('MODEL_PROVIDER_ERROR');
    const body = JSON.stringify({
      model: this.model,
      messages: messages.map(wireMessage),
      tools: options.tools,
      stream: false,
      max_tokens: options.maxTokens,
    });
    const payload = await this.send(body, options.deadline, options.count, options.maxTokens, options.signal);
    try {
      return JSON.parse(payload);
    } catch {
      throw Error('MODEL_INVALID_JSON');
    }
  }
}

// Only a trusted host can supply a model instance. A request can select
// a profile by ID but cannot supply model code or callbacks.
async function nativeCompletion(
  model: BaseChatModel, messages: Message[], options: CallOptions, requestTimeout?: RequestTimeout,
  onUsage?: UsageListener,
): Promise<Completion> {
  // BaseChatModel automatically enables these even with callbacks: [].
  if (['LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING',
    'LANGCHAIN_TRACING', 'LANGCHAIN_VERBOSE'].some(key => process.env[key] === 'true'))
    throw Error('MODEL_PROVIDER_ERROR');
  const { tools } = options;
  const limit = typeof requestTimeout === 'function'
    ? requestTimeout(Buffer.byteLength(JSON.stringify({ messages, tools })), options.maxTokens) : requestTimeout;
  const remaining = options.deadline - Date.now();
  if (remaining <= 0) throw Error('TIME_BUDGET');
  if (options.signal?.aborted) throw Error('CANCELLED');
  const timeoutMs = Math.min(remaining, limit ?? remaining);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let reply: AIMessage;
  try {
    // Third-party integrations may normalize schemas and content in place.
    // They must not mutate the host's validation rules or committed history.
    const bound = tools?.length ? model.bindTools?.(structuredClone(tools)) : model;
    if (!bound) throw Error('MODEL_PROVIDER_ERROR');
    const input = structuredClone(messages).map(toChatMessage);
    options.count();
    const call = { signal, maxTokens: options.maxTokens, callbacks: [] };
    reply = await raceWithSignal(bound.invoke(input, call), signal);
    signal.throwIfAborted();
  } catch {
    if (options.signal?.aborted) throw Error('CANCELLED');
    if (Date.now() >= options.deadline || (timeout.aborted && timeoutMs === remaining)) throw Error('TIME_BUDGET');
    if (timeout.aborted) throw Error('MODEL_REQUEST_TIMEOUT');
    throw Error('MODEL_PROVIDER_ERROR');
  }
  if (!AIMessage.isInstance(reply)) throw Error('MODEL_PROVIDER_ERROR');
  const { finish_reason, stop_reason, model_name } = reply.response_metadata;
  const usage = reply.usage_metadata;
  if (onUsage && usage) reportUsage(onUsage, {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    prompt_cache_hit_tokens: usage.input_token_details?.cache_read,
  }, model_name);
  if (finish_reason === 'length' || stop_reason === 'max_tokens')
    return { choices: [{ finish_reason: 'length' }] };
  if (finish_reason === 'content_filter') throw Error('MODEL_CONTENT_FILTERED');
  if (reply.additional_kwargs.refusal || stop_reason === 'refusal') throw Error('MODEL_REFUSED');
  if (stop_reason && !['end_turn', 'tool_use', 'stop_sequence'].includes(String(stop_reason)))
    throw Error('MODEL_PROVIDER_ERROR');
  // Never select the one parseable action out of a mixed response. A
  // provider's raw and normalized call lists must describe the same turn.
  const raw = reply.additional_kwargs.tool_calls;
  if (reply.invalid_tool_calls?.length || (raw !== undefined &&
      (!Array.isArray(raw) || raw.length !== (reply.tool_calls?.length ?? 0))))
    throw Error('MODEL_INVALID_TOOL_CALL');
  let message: Reply;
  try {
    message = assistantReply(reply);
  } catch {
    throw Error('MODEL_INVALID_TOOL_CALL');
  }
  return {
    model: model_name,
    choices: [{
      finish_reason: typeof finish_reason === 'string' ? finish_reason : message.tool_calls.length ? 'tool_calls' : 'stop',
      message,
    }],
  };
}

type Inference = (messages: Message[], options: CallOptions) => Promise<Completion>;

export function bindChatModel(
  config: Endpoint | (LangChainConfig & { requestTimeoutMs?: RequestTimeout }), transport: typeof fetch,
  onUsage?: UsageListener,
): Inference {
  if ('langChain' in config)
    return (messages, options) => nativeCompletion(config.langChain, messages, options, config.requestTimeoutMs, onUsage);
  const model = new ChatCompletions(config.model, completionsTransport(config, transport));
  return async (messages, options) => {
    const { tools, ...call } = options;
    const bound = tools ? model.bindTools(tools) : model;
    const result = await bound.invoke(messages.map(toChatMessage), call);
    if (onUsage && result?.usage) reportUsage(onUsage, result.usage, result.model, config.key);
    return result;
  };
}
