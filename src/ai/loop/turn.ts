import { validateCall, type ToolArguments } from '../tools/definitions.js';
import { defaultConversationBytes, imageOnly, messagesFor, remember, type History } from './context.js';
import type { Decide, InferenceOptions, Message, PromptImage, Reply, Tool } from './protocol.js';

type Input = {
  instructions: string;
  input: object;
  tools: Tool[];
  image?: PromptImage;
  historyInput?: object;
};

type Projection = {
  messages: Message[];
  tools: Tool[];
  historyInput: (args: ToolArguments) => object;
  options?: InferenceOptions;
};

// Safe fallback when a whole exchange cannot fit. Never include model prose,
// raw arguments, coordinates, target refs or unrecognized function names.
export type StepSummary = Readonly<{ tool: string; outcome: string }>;

export type Decision = {
  reply: Reply;
  name: string;
  callId?: string;
  rejected: string | null;
  args: ToolArguments;
  commit(result: { outcome: string; [key: string]: unknown }): void;
};

// One user turn or one task round. A decision is either terminal (the owner
// returns), or explicitly settled before another inference can start. Only
// domain code can dispatch a phone action or decide whether it succeeded.
export class AgentTurn {
  private history: History = [];
  private pending?: symbol;
  private previous?: StepSummary;
  private attempts = 0;
  private replies = 0;

  constructor(
    private readonly decide: Decide,
    private readonly deadline: number,
    private readonly check: () => void,
  ) {}

  get modelCalls() { return this.attempts; }
  get decisions() { return this.replies; }
  get reviewBytes() { return this.decide.contextBytes ?? defaultConversationBytes; }

  // An isolated, read-only assessment of a pending finish. Do not transfer
  // planning history or offer device tools to the reviewer.
  async assess(instructions: string, input: object, schema: Tool, onReviewRetry?: () => void,
    decode = validateCall) {
    this.check();
    const tools = [schema];
    const review = schema.function.name === 'verify_goal';
    const messages = messagesFor(instructions, [], input, tools, review ? this.reviewBytes : this.decide.contextBytes);
    const invoke = (reviewAttempt: 1 | 2) => this.decide(messages, tools, this.deadline,
      () => this.attempts++, review ? { reviewAttempt } : undefined);
    // Only this isolated verdict may be retried against the same evidence.
    // Never replay an action or allow a response cut off mid-call to pass.
    const reply = await invoke(1).catch(error => {
      if (!review || !(error instanceof Error) || error.message !== 'MODEL_REPLY_TRUNCATED') throw error;
      this.check();
      onReviewRetry?.();
      return invoke(2);
    });
    this.check();
    if (reply.tool_calls.length !== 1) return;
    const { name, arguments: raw } = reply.tool_calls[0].function;
    const parsed = decode(tools, name, raw);
    if (typeof parsed !== 'string') return parsed;
  }

  // A perception request shares the turn's deadline and accounting, but has
  // no tools, dialogue, or access to the planner's working history.
  async readImage(image: PromptImage, read: Decide = this.decide, context?: Pick<Input, 'instructions' | 'input'>) {
    if (this.pending) throw Error('DECISION_PENDING');
    this.pending = Symbol();
    try {
      this.check();
      const messages = context
        ? messagesFor(context.instructions, [], context.input, [], read.contextBytes, image)
        : imageOnly(image, read.contextBytes);
      const reply = await read(messages, [], this.deadline, () => this.attempts++);
      this.check();
      if (!reply.tool_calls.length) return reply.content;
    } finally {
      this.pending = undefined;
    }
  }

  async next({ instructions, input, tools, image, historyInput }: Input): Promise<Decision> {
    const { decision } = await this.nextProjected((history, limit) => ({
      messages: messagesFor(instructions, history, input, tools, limit, image),
      tools,
      historyInput: () => historyInput ?? input,
    }));
    return decision;
  }

  // Chat must project controls and the tool schema together.
  // Stage pruning on a copy so a failed image/request cannot erase receipts.
  async nextProjected<T extends Projection>(project: (history: History, limit?: number, previous?: StepSummary) => T) {
    if (this.pending) throw Error('DECISION_PENDING');
    const ticket = Symbol();
    this.pending = ticket;
    try {
      this.check();
      const history = this.history.slice();
      const prompt = project(history, this.decide.contextBytes, this.previous);
      const reply = await this.decide(prompt.messages, prompt.tools, this.deadline, () => this.attempts++, prompt.options);
      this.replies++;
      this.check();
      const call = reply.tool_calls[0];
      const parsed = reply.tool_calls.length === 1
        ? validateCall(prompt.tools, call.function.name, call.function.arguments)
        : 'ONE_ACTION_PER_OBSERVATION';
      const args = typeof parsed === 'string' ? {} : parsed;
      const decision: Decision = {
        reply,
        name: call?.function.name ?? 'rejected',
        callId: call?.id,
        rejected: typeof parsed === 'string' ? parsed : null,
        args,
        commit: result => {
          if (this.pending !== ticket) throw Error('DECISION_ALREADY_SETTLED');
          const receipt = JSON.stringify(result);
          remember(history, prompt.historyInput(args), reply, reply.tool_calls.map(() => receipt));
          this.history = history;
          this.previous = Object.freeze({
            tool: typeof parsed === 'string' ? 'rejected' : call.function.name,
            outcome: result.outcome,
          });
          this.pending = undefined;
        },
      };
      return { prompt, decision };
    } catch (error) {
      this.pending = undefined;
      throw error;
    }
  }
}
