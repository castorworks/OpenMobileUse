import { setTimeout as sleep } from 'node:timers/promises';

export type RequestTimeout = number | ((bytes: number, maxTokens: number, timedOut?: boolean) => number);
export type Endpoint = {
  model: string;
  baseURL: string;
  key?: string;
  requestTimeoutMs?: RequestTimeout;
  maxRetries?: number;
};

// A model may be rebound to different tools on every observation. Share
// the cooldown across those bindings, never across unrelated runs.
export function completionsTransport(config: Endpoint, transport: typeof fetch) {
  const maxRetries = config.maxRetries ?? 2;
  let retryAt = 0;
  return async (body: string, deadline: number, count: () => void, maxTokens: number, cancellation?: AbortSignal) => {
    const bytes = Buffer.byteLength(body);
    let timedOut = false;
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
      const requestTimeoutMs = typeof config.requestTimeoutMs === 'function'
        ? config.requestTimeoutMs(bytes, maxTokens, timedOut) : config.requestTimeoutMs;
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
        timedOut ||= timeout.aborted;
        res = undefined;
      }
      if (payload !== undefined) return payload;
      const retry = !res || [429, 500, 502, 503, 504].includes(res.status);
      const header = retry && res?.headers.get('retry-after');
      let delay = attempt < maxRetries ? 300 * 2 ** attempt : 0;
      if (header) {
        const ms = /^\d+(\.\d+)?$/.test(header)
          ? Number(header) * 1000
          : Date.parse(header) - Date.now();
        // A zero or stale Retry-After is not permission to spin.
        if (Number.isFinite(ms)) delay = Math.max(ms, Math.min(delay, 150 * 2 ** Math.min(attempt, 2)));
      }
      if (retry) retryAt = Date.now() + delay + (delay ? Math.floor(Math.random() * 60) : 0);
      if (!retry || attempt >= maxRetries) {
        if (res) throw new Error('MODEL_HTTP_' + res.status);
        throw new Error(timeout.aborted ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_NETWORK_ERROR');
      }
    }
  };
}
