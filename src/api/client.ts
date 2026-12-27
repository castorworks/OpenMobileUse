import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { previewMediaType } from './preview.js';
import type { RecordingOptions, ScreenRecording } from '../service/recording/types.js';
import type { RunKind, RunRequest } from '../shared/runs.js';
export type { RecordingOptions, RecordingPart, ScreenRecording } from '../service/recording/types.js';
export type { ActionConstraints, RunKind, RunRequest } from '../shared/runs.js';

export const defaultApiURL = 'http://127.0.0.1:18765';
export type RunStatus =
  | 'queued' | 'running' | 'cancelling'
  | 'succeeded' | 'failed' | 'cancelled';
export type RunSummary = {
  id: string;
  deviceId: string;
  kind: RunKind;
  title?: string;
  status: RunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  lastEventId: number;
  conversationId?: string;
};
export type Artifact = {
  id: string;
  kind: 'screenshot' | 'layout' | 'report';
  mediaType: string;
  url: string;
  observedAt?: string;
  observationId?: string;
};
export type Run = RunSummary & {
  result?: { kind: RunKind; screenRecording?: ScreenRecording; screenRecordings?: ScreenRecording[] } & Record<string, unknown>;
  reason?: string;
  cleanupError?: string;
  artifacts: Artifact[];
};
export type RunEvent = {
  sequence: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
};
export type AntiIdleSettings = {
  enabled: boolean; canEdit: boolean; canEditGlobal: boolean;
  devices: { id: string; mode: 'inherit' | 'on' | 'off'; status: string }[];
};

type RequestOptions = {
  method?: string;
  timeoutMs?: number;
  body?: unknown;
  headers?: HeadersInit;
  signal?: AbortSignal;
};
type EventOptions = { after?: number; signal?: AbortSignal };

export function terminalRunStatus(status: RunStatus) {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export class ApiError extends Error {
  constructor(readonly code: string, readonly status: number, readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ApiError';
  }
}

export function isTransientApiError(error: unknown) {
  return error instanceof ApiError &&
    (['API_UNREACHABLE', 'API_TIMEOUT'].includes(error.code) || [502, 503, 504].includes(error.status));
}

export function apiURL(value = defaultApiURL) {
  let base: URL;
  try {
    base = new URL(value);
  } catch {
    throw new ApiError('API_INVALID_URL', 0);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) ||
    base.username || base.password || base.search || base.hash
  ) {
    throw new ApiError('API_INVALID_URL', 0, 'Use HTTPS or loopback HTTP');
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  return base;
}

export class ApiClient {
  private readonly base: URL;
  private readonly token: string;
  private readonly fetch: typeof fetch;

  constructor(options: { baseURL?: string; token: string; fetch?: typeof fetch }) {
    if (/[^!-~]/.test(options.token)) throw new ApiError('API_TOKEN_INVALID', 0);
    this.base = apiURL(options.baseURL);
    this.token = options.token;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  private url(path: string) {
    const url = path.startsWith('/api/') || path === '/api' || path.startsWith('/openapi.') ||
      path.startsWith('/healthz') || path.startsWith('/readyz')
      ? new URL(path.slice(1), this.base)
      : new URL(path, this.base);
    if (url.origin !== this.base.origin || url.username || url.password || url.hash)
      throw new ApiError('API_INVALID_URL', 0);
    return url;
  }

  async request(path: string, options: RequestOptions = {}) {
    const url = this.url(path);
    const headers = new Headers(options.headers);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    if (this.token) headers.set('Authorization', 'Bearer ' + this.token);
    else {
      headers.delete('Authorization');
      if (!['healthz', 'readyz', 'openapi.json'].some((name) => url.pathname === this.base.pathname + name))
        throw new ApiError('API_TOKEN_REQUIRED', 0);
    }
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const stream = headers.get('Accept') === 'text/event-stream' || headers.get('Accept') === previewMediaType;
    const timeout = stream ? undefined : AbortSignal.timeout(options.timeoutMs ?? 30000);
    const signal = options.signal && timeout
      ? AbortSignal.any([options.signal, timeout])
      : options.signal ?? timeout;
    let response: Response;
    try {
      response = await this.fetch(url, {
        method: options.method ?? 'GET',
        body,
        headers,
        redirect: 'error',
        signal,
      });
    } catch {
      options.signal?.throwIfAborted();
      throw new ApiError(timeout?.aborted ? 'API_TIMEOUT' : 'API_UNREACHABLE', 0);
    }
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      const code = typeof problem?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(problem.code)
        ? problem.code
        : 'API_HTTP_ERROR';
      throw new ApiError(code, response.status, typeof problem?.detail === 'string' ? problem.detail : undefined);
    }
    return response;
  }

  async json<T>(path: string, options?: RequestOptions): Promise<T> {
    const response = await this.request(path, options);
    try {
      return await response.json() as T;
    } catch {
      options?.signal?.throwIfAborted();
      throw new ApiError('API_INVALID_RESPONSE', response.status);
    }
  }

  getAntiIdle(signal?: AbortSignal) {
    return this.json<AntiIdleSettings>('/api/anti-idle', { signal });
  }

  setAntiIdle(mode: 'on' | 'off' | 'inherit', deviceId?: string, signal?: AbortSignal) {
    return this.json<AntiIdleSettings>('/api/anti-idle', { method: 'PUT', body: { mode, deviceId }, signal });
  }

  startRecording(input: RecordingOptions & { deviceId: string }, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) {
    return this.json<ScreenRecording>('/api/recordings', {
      method: 'POST', body: input, signal: options.signal,
      headers: { 'Idempotency-Key': options.idempotencyKey ?? randomUUID() },
    });
  }

  listRecordings(deviceId: string, signal?: AbortSignal) {
    return this.json<{ items: ScreenRecording[] }>('/api/recordings?deviceId=' + encodeURIComponent(deviceId), { signal });
  }

  getRecording(id: string, signal?: AbortSignal) {
    return this.json<ScreenRecording>('/api/recordings/' + encodeURIComponent(id), { signal });
  }

  async waitRecording(id: string, options: { signal?: AbortSignal; intervalMs?: number } = {}) {
    const signal = options.signal ?? AbortSignal.timeout(5 * 60 * 60 * 1000);
    let retries = 0;
    for (;;) {
      signal.throwIfAborted();
      try {
        const item = await this.getRecording(id, signal);
        if (item.id !== id) throw new ApiError('API_INVALID_RESPONSE', 200);
        if (item.status === 'completed' || item.status === 'failed') return item;
        retries = 0;
      } catch (error) {
        if (!isTransientApiError(error) || ++retries > 3) throw error;
      }
      await sleep(options.intervalMs ?? 1000, undefined, { signal });
    }
  }

  stopRecording(id: string, signal?: AbortSignal) {
    return this.json<ScreenRecording>('/api/recordings/' + encodeURIComponent(id) + '/stop', { method: 'POST', signal });
  }

  // Return the response so callers can stream multi-gigabyte recordings directly to disk.
  async downloadRecording(id: string, options: { part?: number; signal?: AbortSignal; timeoutMs?: number } = {}) {
    const { part } = options;
    if (part !== undefined && (!Number.isInteger(part) || part < 1 || part > 2000))
      throw new ApiError('INVALID_PARAMETER', 400);
    const path = '/api/recordings/' + encodeURIComponent(id) + '/file';
    const response = await this.request(part === undefined ? path : path + '?part=' + part, {
      headers: { Accept: 'video/mp4' }, signal: options.signal, timeoutMs: options.timeoutMs ?? 4 * 60 * 60 * 1000,
    });
    const size = Number(response.headers.get('Content-Length'));
    if (response.status !== 200 || !response.body || !Number.isSafeInteger(size) || size <= 0 ||
        response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'video/mp4') {
      await response.body?.cancel().catch(() => {});
      throw new ApiError('API_INVALID_RESPONSE', response.status);
    }
    return response;
  }

  submitRun(input: RunRequest, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) {
    return this.json<RunSummary>('/api/runs', {
      method: 'POST',
      body: input,
      headers: { 'Idempotency-Key': options.idempotencyKey ?? randomUUID() },
      signal: options.signal,
    });
  }

  getRun(id: string, signal?: AbortSignal) {
    return this.json<Run>('/api/runs/' + encodeURIComponent(id), { signal });
  }

  cancelRun(id: string, signal?: AbortSignal) {
    return this.json<Run>('/api/runs/' + encodeURIComponent(id) + '/cancel', { method: 'POST', signal });
  }

  async waitRun(id: string, options: { signal?: AbortSignal; onRun?: (run: Run) => unknown; intervalMs?: number; followContinuations?: boolean } = {}) {
    let retries = 0;
    const visited = new Set([id]);
    let parent: Run | undefined;
    for (;;) {
      let run: Run;
      try {
        run = await this.getRun(id, options.signal);
      } catch (error) {
        if (!isTransientApiError(error) || retries === 3) throw error;
        await sleep(250 * 2 ** retries++, undefined, { signal: options.signal });
        continue;
      }
      retries = 0;
      if (parent && (run.id !== id || run.kind !== 'chat' || run.deviceId !== parent.deviceId ||
          run.conversationId !== parent.conversationId)) throw new ApiError('API_INVALID_RESPONSE', 200);
      await options.onRun?.(run);
      if (terminalRunStatus(run.status)) {
        const next = run.result?.continuedBy;
        if (options.followContinuations === false || !next) return run;
        if (run.kind !== 'chat' || run.status !== 'failed' || run.reason !== 'TIME_BUDGET' ||
            run.result?.autoContinuable !== true || run.result.replyRequested !== false || run.cleanupError ||
            !run.conversationId || typeof next !== 'string' || visited.has(next) || visited.size >= 3)
          throw new ApiError('API_INVALID_RESPONSE', 200);
        parent = run;
        id = next;
        visited.add(id);
        continue;
      }
      await sleep(options.intervalMs ?? 250, undefined, { signal: options.signal });
    }
  }

  async *events(id: string, { after = 0, signal }: EventOptions = {}): AsyncGenerator<RunEvent> {
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (after) headers['Last-Event-ID'] = String(after);
    const response = await this.request('/api/runs/' + encodeURIComponent(id) + '/events', { headers, signal });
    if (!response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError('API_INVALID_RESPONSE', response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ApiError('API_INVALID_RESPONSE', response.status);
    const decoder = new TextDecoder();
    let chunk = '';
    let sequence: string | undefined;
    let data: string[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        chunk += decoder.decode(value, { stream: !done });
        for (let newline = chunk.search(/[\r\n]/); newline !== -1; newline = chunk.search(/[\r\n]/)) {
          const carriage = chunk[newline] === '\r';
          if (carriage && newline === chunk.length - 1 && !done) break;
          const line = chunk.slice(0, newline);
          chunk = chunk.slice(newline + (carriage && chunk[newline + 1] === '\n' ? 2 : 1));
          if (!line) {
            if (data.length) {
              let event: RunEvent;
              try {
                event = JSON.parse(data.join('\n'));
              } catch {
                throw new ApiError('API_INVALID_RESPONSE', response.status);
              }
              if (!Number.isSafeInteger(event?.sequence) || String(event.sequence) !== sequence)
                throw new ApiError('API_INVALID_RESPONSE', response.status);
              if (event.sequence > after) {
                after = event.sequence;
                yield event;
              }
            }
            data = [];
            sequence = undefined;
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
          } else if (line.startsWith('id:')) {
            sequence = line.slice(3).replace(/^ /, '');
          }
        }
        if (done) return;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
