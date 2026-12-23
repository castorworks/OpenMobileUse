// Default model fixture for a direct, fully satisfied request. A test may
// override completion or omit it with undefined to exercise invalid calls.
export function chatArguments(name, observationId, args) {
  const completion = name === 'finish' || name === 'finish_visual' ? 'complete' : undefined;
  return JSON.stringify({ observationId, completion, ...args });
}
