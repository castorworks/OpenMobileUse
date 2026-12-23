import timers from 'node:timers/promises';

// These failures carry no usable tool call. A retry must obtain a new
// decision, with the original time limit and no replay of device actions.
export function retryableModelError(code: string): boolean {
  return [
    'MODEL_INVALID_JSON', 'MODEL_REPLY_TRUNCATED', 'MODEL_INVALID_TOOL_CALL', 'MODEL_TOOL_CALL_REQUIRED',
    'MODEL_NETWORK_ERROR', 'MODEL_REQUEST_TIMEOUT', 'MODEL_HTTP_408', 'MODEL_HTTP_429',
    'MODEL_HTTP_500', 'MODEL_HTTP_502', 'MODEL_HTTP_503', 'MODEL_HTTP_504',
  ].includes(code);
}

export async function retryDelay(attempt: number, deadline: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Error('TIME_BUDGET');
  const delay = Math.min(150 * 2 ** (attempt - 1), 15_000, remaining);
  try {
    await timers.setTimeout(delay, undefined, { signal });
  } finally {
    // timers/promises wraps the service's cancellation reason in AbortError.
    signal.throwIfAborted();
  }
  if (Date.now() >= deadline) throw Error('TIME_BUDGET');
}
