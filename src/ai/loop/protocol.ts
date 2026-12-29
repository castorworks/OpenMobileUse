// Contract between the turn coordinator and a model adapter. No device or provider dependencies.
type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };
export interface Reply {
  role: 'assistant';
  content: string | null;
  reasoning_content?: string;
  tool_calls: Call[];
}
export type Message =
  | Reply
  | { role: 'user' | 'system'; content: string }
  | {
      role: 'user';
      content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
    }
  | { role: 'tool'; content: string; tool_call_id: string };
export type TextField = { type: 'string'; enum?: string[]; maxLength?: number; pattern?: string };
type TextRecord = {
  type: 'object';
  properties: Record<string, TextField>;
  required: string[];
  additionalProperties: false;
};
export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<
        string,
        | TextField
        | { type: 'array'; items: { type: 'string'; enum: string[] }; maxItems: number; uniqueItems: true }
        | { type: 'array'; items: TextRecord; maxItems: number }
        | { type: 'integer'; enum: number[] }
        | { type: 'integer'; minimum: number; maximum: number }
        | { type: 'number'; minimum: 0; maximum: 1 }
      >;
      required: string[];
      additionalProperties: false;
    };
  };
}
export interface Decide {
  (messages: Message[], tools: Tool[], deadline: number, count: () => void, options?: InferenceOptions): Promise<Reply>;
  contextBytes?: number;
}

// One provider response. Missing counters are never estimated from text
// length, total tokens, or the difference between other counters.
export type ModelUsage = {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheMissTokens?: number;
  model?: string;
};

export type PromptImage = { url: string; text: string; width: number; height: number };

export type InferenceOptions = { observationIdInInput?: boolean; reviewAttempt?: 1 | 2 };
