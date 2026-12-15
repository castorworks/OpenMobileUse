import type { Message, PromptImage, Reply, Tool } from './protocol.js';

function imageMessage(text: string, url: string): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text }, { type: 'image_url', image_url: { url } }],
  };
}

// Charge for the image at model resolution, not the base64 transport encoding.
// Tile cost is a host-side estimate. The endpoint controls actual tokenization.
function prompt(system: string, current: object, tools: Tool[], image?: PromptImage, goal?: object) {
  const first: Message = { role: 'system', content: system };
  const anchor: Message | undefined = goal && { role: 'user', content: JSON.stringify(goal) };
  const last: Message = { role: 'user', content: JSON.stringify(current) };
  const prefix = anchor ? [first, anchor] : [first];
  const messages: Message[] = [...prefix, last];
  let vision = 0;
  if (image) {
    messages.push(imageMessage(image.text, ''));
    const tiles = Math.ceil(image.width / 512) * Math.ceil(image.height / 512);
    vision = (128 + tiles * 256) * 3;
  }
  return { prefix, anchor, last, bytes: Buffer.byteLength(JSON.stringify([messages, tools])) + vision };
}

export function promptBytes(system: string, current: object, tools: Tool[], image?: PromptImage, goal?: object) {
  return prompt(system, current, tools, image, goal).bytes;
}

// A committed group is immutable and may be budgeted hundreds of times.
const sizes = new WeakMap<Message[], number>();

// Replacing a group's array brackets with a message separator saves one byte.
export function historyGroupBytes(group: Message[]) {
  return sizes.get(group) ?? Buffer.byteLength(JSON.stringify(group)) - 1;
}

// Keep assistant calls, reasoning, and their tool results as one group when pruning.
export function messagesFor(
  system: string,
  history: Message[][],
  current: object,
  tools: Tool[],
  limit: number | { historyBytes: number; totalBytes?: number } = 32000,
  image?: PromptImage,
  goal?: object,
) {
  const { prefix, anchor, last, bytes } = prompt(system, current, tools, image, goal);
  let remaining = (typeof limit === 'number' ? limit : limit.totalBytes ?? Infinity) - bytes;
  const latest = history.length ? historyGroupBytes(history[history.length - 1]) : 0;
  const source = goal ?? current;
  if (remaining < latest && 'dialogue' in source && Array.isArray(source.dialogue)) {
    // Prioritize the latest request and tool result over older dialogue nested in the user message.
    const turns = source.dialogue;
    let start = 0;
    while (remaining < latest && start < turns.length - 1) {
      remaining += Buffer.byteLength(JSON.stringify(JSON.stringify(turns[start++]))) - 1;
    }
    (anchor ?? last).content = JSON.stringify({ ...source, dialogue: turns.slice(start) });
  }
  if (remaining < 0) throw new Error('CONTEXT_BUDGET');
  if (typeof limit !== 'number') remaining = Math.min(remaining, limit.historyBytes);
  let start = history.length;
  while (start > 0) {
    remaining -= start === history.length ? latest : historyGroupBytes(history[start - 1]);
    if (remaining < 0) break;
    start--;
  }
  history.splice(0, start);
  const messages = [...prefix, ...history.flat(), last];
  if (image) messages.push(imageMessage(image.text, image.url));
  return messages;
}
export type History = Message[][];
export function remember(history: History, observation: object, reply: Reply, results: string[]) {
  if (reply.tool_calls.length !== results.length) throw Error('MISSING_TOOL_RECEIPT');
  // Isolate the snapshot from both a mutable transport reply and later
  // projections. Staging a shallow copy of the outer history is then enough.
  const snapshot = {
    ...reply,
    tool_calls: reply.tool_calls.map(c => Object.freeze({ ...c, function: Object.freeze({ ...c.function }) })),
  };
  Object.freeze(snapshot.tool_calls);
  const group: Message[] = [
    { role: 'user', content: JSON.stringify(observation) },
    snapshot,
    ...snapshot.tool_calls.map((c, i) => ({
      role: 'tool' as const,
      tool_call_id: c.id,
      content: results[i],
    })),
  ];
  group.forEach(Object.freeze);
  Object.freeze(group);
  sizes.set(group, historyGroupBytes(group));
  history.push(group);
}
