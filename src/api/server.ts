import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apiDocument, header, matchOperation, operationBody, operationIds, operationParameters } from './contract.js';
import { ApiData, ApiError, hasPermission, requirePermission, type Grant, type Principal } from '../storage/api-data.js';
import { localConnectionFile, localInstanceHeader, publishLocalConnection } from '../service/local-connection.js';
import { RunService, type RunServiceOptions } from '../service/runs/service.js';
import { SkillCatalog } from '../automation/workflows/catalog.js';
import { authorizeRun } from './access.js';
import { discoverChatSkills, resolveChatSkill } from './chat-skills.js';
import type { Delivery, Handler } from './routes/types.js';
import { deviceRoutes } from './routes/device.js';
import { DevicePreviews } from './routes/preview.js';
import { runRoutes } from './routes/run.js';
import { scriptRoutes } from './routes/script.js';
import { conversationRoutes } from './routes/conversation.js';

const defaultHost = '127.0.0.1';
export const defaultPort = 18765;
const statusTitles: Record<number, string> = {
  400: 'Invalid request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found',
  405: 'Method not allowed', 409: 'Conflict', 410: 'Gone', 412: 'Precondition failed',
  413: 'Payload too large', 415: 'Unsupported media type', 422: 'Invalid operation',
  428: 'Precondition required', 429: 'Limit exceeded', 500: 'Internal error', 503: 'Service unavailable',
};
const localAddress = (host: string) => ['127.0.0.1', '::1', 'localhost'].includes(host);

async function clearConnection(directory: string, instanceId: string) {
  const file = join(directory, localConnectionFile);
  try {
    const current: { instanceId?: string } | null = JSON.parse(await readFile(file, 'utf8'));
    if (current?.instanceId === instanceId) await rm(file, { force: true });
  } catch {
    // A missing or unreadable announcement can be rejected by the client's health check.
  }
}

export interface ApiServerOptions {
  directory: string;
  /** Optional catalog supplied by an embedding host. No presets are loaded by default. */
  skillCatalog?: SkillCatalog;
  lockDirectory?: string;
  host?: string;
  port?: number;
  bootstrapToken?: string;
  tls?: { cert: Buffer; key: Buffer };
  origins?: string[];
  drivers?: RunServiceOptions['drivers'];
  driverOptions?: RunServiceOptions['driverOptions'];
  profiles?: RunServiceOptions['profiles'];
  limits?: RunServiceOptions['limits'];
  announceLocalConnection?: boolean;
  desktopManaged?: boolean;
  logger?: (record: { method: string; operation?: string; status: number; subject?: string; durationMs: number }) => void;
}

export async function createApiServer(options: ApiServerOptions) {
  const host = options.host ?? defaultHost;
  const instanceId = randomUUID();
  if (!localAddress(host) && !options.tls) throw new ApiError(400, 'HTTPS_REQUIRED');
  const lockDirectory = options.lockDirectory ?? options.directory;
  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const instanceLock = new DatabaseSync(join(lockDirectory, 'omu-serve.lock.sqlite'));
  try {
    instanceLock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    instanceLock.close();
    if ((error as { errcode?: number }).errcode === 5) throw new ApiError(409, 'SERVICE_ALREADY_RUNNING');
    throw error;
  }

  let data: ApiData;
  try {
    data = new ApiData(options.directory, options.bootstrapToken);
    data.seedScripts();
  } catch (error) {
    instanceLock.close();
    throw error;
  }
  let inFlight = 0;
  let announcedUrl: string | undefined;
  let closing: Promise<void> | undefined;
  let draining = false;
  let ready = false;

  const grantFor = (principal: Principal) => {
    const grant = data.currentGrant(principal);
    if (!grant) throw new ApiError(401, 'UNAUTHORIZED');
    return grant;
  };

  const skills = options.skillCatalog ?? new SkillCatalog(join(options.directory, 'skills'), false);
  const runs: RunService = new RunService({
    data,
    artifactDir: data.artifactDir,
    drivers: options.drivers,
    driverOptions: options.driverOptions,
    profiles: options.profiles,
    limits: options.limits,
    resources: {
      chatSkills(principal, platform) {
        const grant = grantFor(principal);
        if (!hasPermission(grant, 'scripts:read')) return;
        return {
          discover: query => discoverChatSkills(data, grant, skills, platform, query),
          resolve: candidate => resolveChatSkill(data, grant, skills, platform, candidate),
        };
      },
      resolveSkill: (id, version, platform, skillArgs) => skills.resolve(id, version, platform, undefined, skillArgs),
      resolveScript(principal, id, etag) {
        const grant = grantFor(principal);
        requirePermission(grant, 'scripts:read');
        return data.getScriptContent(grant, id, etag).document;
      },
      scriptTitle(principal, id) {
        return data.getScript(grantFor(principal), id).summary.title;
      },
      beginConversation(principal, request, runId) {
        return data.beginConversation(grantFor(principal), request, runs.getDevice(request.deviceId), runId);
      },
      conversationDialogue(principal, id, turn, contextBytes) {
        return data.conversationDialogue(grantFor(principal), id, turn, contextBytes);
      },
      navigationAnchors(principal, id, app) {
        return data.navigationAnchors(grantFor(principal), id, app);
      },
      previousCheckpoint(principal, id, turn) {
        return data.previousCheckpoint(grantFor(principal), id, turn);
      },
      checkpoint(id, runId, state) {
        data.checkpoint(id, runId, state);
      },
      recordConversationStep(change) {
        data.recordConversationStep(change);
      },
      completeConversation(change) {
        return data.completeConversation(change);
      },
    },
    authorized(principal, request) {
      try {
        authorizeRun(grantFor(principal), request);
        return true;
      } catch {
        return false;
      }
    },
  });

  const previews = new DevicePreviews(data, runs);
  const handlers: Record<string, Handler> = {
    streamDevicePreview: previews.stream,
    sendDeviceTouch: previews.touch,
    health: ({ send }) => send(200, { status: 'ok' }, { [localInstanceHeader]: instanceId }),
    readiness: ({ send }) => {
      if (!ready || draining) throw new ApiError(503, 'SERVICE_UNAVAILABLE');
      send(200, { status: 'ok' });
    },
    openApiDocument: ({ send }) => send(200, apiDocument),
    getCapabilities: ({ send }) => send(200, {
      ...runs.capabilities(), desktopManaged: !!options.desktopManaged && !!announcedUrl,
    }),
    stopIdleDesktopService({ grant, parameters, request, send }) {
      if (!options.desktopManaged || !announcedUrl || request.headers.origin ||
          grant?.subject !== 'desktop-local' || !grant.devices.includes('*') || parameters[localInstanceHeader] !== instanceId)
        throw new ApiError(403, 'FORBIDDEN');
      if (inFlight !== 1 + previews.size || !runs.beginIdleShutdown()) throw new ApiError(409, 'SERVICE_BUSY');
      draining = true;
      send(204);
      setImmediate(() => { void close().catch(() => {}); });
    },
    ...deviceRoutes(runs),
    ...runRoutes(data, runs, () => draining),
    ...scriptRoutes(data, runs, skills),
    ...conversationRoutes(data, runs),
  };

  if (operationIds.some((id) => typeof handlers[id] !== 'function') || Object.keys(handlers).length !== operationIds.length)
    throw new Error('API_CONTRACT_ROUTING_MISMATCH');

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    inFlight++;
    // A response (especially a PNG) may still be flushing after its handler
    // returns. A disconnected client can also leave an async handler running.
    let handled = false, flushed = false;
    const complete = () => {
      if (flushed) return;
      flushed = true;
      if (handled) inFlight--;
    };
    response.once('finish', complete);
    response.once('close', complete);
    const started = Date.now();
    const method = request.method ?? 'GET';
    let operationId: string | undefined;
    let grant: Grant | undefined;
    const send: Delivery = (status, body, headers = {}) => {
      response.writeHead(status, {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
        ...headers,
      });
      response.end(body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      if (draining) throw new ApiError(503, 'SERVICE_DRAINING');
      const origin = header(request, 'origin');
      if (origin) {
        if (!options.origins?.includes(origin)) throw new ApiError(403, 'ORIGIN_FORBIDDEN');
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Vary', 'Origin');
        response.setHeader('Access-Control-Expose-Headers', 'ETag, Location, ' + localInstanceHeader);
      }
      const url = new URL(request.url || '/', 'http://localhost');
      const { operation, pathValues, allowed } = matchOperation(url.pathname, method);
      if (method === 'OPTIONS' && origin && allowed.length) {
        send(204, undefined, {
          'Access-Control-Allow-Methods': [...allowed, 'OPTIONS'].join(', '),
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match, Idempotency-Key, Last-Event-ID',
        });
        return;
      }
      if (!operation) {
        if (allowed.length) {
          response.setHeader('Allow', allowed.join(', '));
          throw new ApiError(405, 'METHOD_NOT_ALLOWED');
        }
        throw new ApiError(404, 'NOT_FOUND');
      }
      operationId = operation.operationId;
      if (operation['x-omu-permission']) {
        grant = data.authenticate(header(request, 'authorization'));
        requirePermission(grant, operation['x-omu-permission']);
        if (!ready) throw new ApiError(503, 'SERVICE_UNAVAILABLE');
      }
      const parameters = operationParameters(operation, request, url, pathValues);
      const body = await operationBody(operation, request, runs.capabilities().limits.requestBytes);
      await handlers[operationId]({ request, response, parameters, body, grant, send });
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error as Error);
        return;
      }
      const issue = error as { status?: number; code?: string; message?: string };
      const status = issue.status && issue.status >= 400 && issue.status <= 599 ? issue.status : 500;
      const code = status === 500 ? 'INTERNAL_ERROR' : issue.code ?? 'REQUEST_FAILED';
      const headers: Record<string, string> = { 'Content-Type': 'application/problem+json' };
      if (status === 401) headers['WWW-Authenticate'] = 'Bearer';
      send(status, {
        type: 'about:blank', title: statusTitles[status] ?? 'Request failed', status, code,
        detail: status !== 500 && issue.message !== code ? issue.message : undefined,
      }, headers);
    } finally {
      handled = true;
      if (flushed) inFlight--;
      request.resume();
      options.logger?.({ method, operation: operationId, status: response.statusCode, subject: grant?.subject, durationMs: Date.now() - started });
    }
  };

  const server = options.tls ? httpsServer(options.tls, handle) : httpServer(handle);
  server.requestTimeout = 30_000;
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? defaultPort, host, () => {
        server.off('error', reject);
        done();
      });
    });
    await runs.start();
    ready = true;
    const bound = server.address();
    if (options.announceLocalConnection && !options.tls && bound && typeof bound !== 'string' &&
        (bound.address === '127.0.0.1' || bound.address === '::1')) {
      announcedUrl = 'http://' + (bound.address === '::1' ? '[::1]' : bound.address) + ':' + bound.port;
      await publishLocalConnection(options.directory, announcedUrl, instanceId);
    }
  } catch (error) {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
    await runs.close().catch(() => {});
    data.close();
    instanceLock.close();
    throw error;
  }

  function close() {
    return closing ??= (async () => {
      draining = true;
      const stopped = new Promise<void>((done) => server.close(() => done()));
      try {
        await previews.close();
        await runs.close();
      } finally {
        server.closeAllConnections();
        await stopped;
        if (announcedUrl) await clearConnection(options.directory, instanceId);
        try { data.close(); }
        finally { instanceLock.close(); }
      }
    })();
  }
  return {
    server,
    url: announcedUrl ?? (options.tls ? 'https://' : 'http://') + (host.includes(':') ? '[' + host + ']' : host) +
      ':' + (server.address() as { port: number }).port,
    close,
  };
}
