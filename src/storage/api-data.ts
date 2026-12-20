import { navigationAnchor, type NavigationAnchor } from '../perception/image/matching.js';
import { HistoryQuery, type HistoryFilter } from './history-query.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Platform } from '../devices/types.js';
import type { Checkpoint } from '../ai/conversation/continuation.js';
import { ConversationGoals } from '../ai/conversation/goals.js';
import { maxScriptSteps } from '../automation/scripts/document.js';
import { bundledScripts } from '../paths.js';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) {
    super(message);
  }
}

export type Principal = { subject: string; tokenId?: string };
export type Grant = Principal & { permissions: string[]; devices: string[] };
type Json = Record<string, unknown>;
type Conversation = {
  id: string; owner: string; device_id: string; platform: Platform; title: string;
  created_at: string; updated_at: string; revision: number; last_turn: number; active_run: string | null;
};
type Script = {
  id: string; owner: string | null; source: 'builtin' | 'user'; title: string; archived: number;
  created_at: string; updated_at: string; revision: number; document: string; platforms: string; step_count: number;
};
type Token = {
  id: string; subject: string; digest: string; permissions: string; devices: string;
};
type Message = {
  id: string; sequence: number; turn: number; role: 'user' | 'assistant'; content: string;
  created_at: string; run_id: string; reply_requested: number | null;
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const timestamp = () => new Date().toISOString();
const contentTag = (value: string) => '"' + hash(value) + '"';
const resourceTag = (value: { id: string; revision: number }) => '"' + value.id + '-' + value.revision + '"';
const builtinScripts = [
  ['145ff830-1c70-40f8-9373-e840e047d239', 'settings-bluetooth', '蓝牙导航'],
  ['aafae2cd-e08b-46be-a005-9125b9e9b1e8', 'settings-search', '设置搜索'],
] as const;
const platforms = ['android', 'harmony', 'ios'];

export const permissions = new Set([
  '*', 'devices:read', 'devices:reconcile', 'devices:diagnose', 'devices:control',
  'runs:read', 'runs:submit', 'runs:cancel', 'artifacts:read',
  'scripts:read', 'scripts:write', 'conversations:read', 'conversations:write',
]);

export function hasPermission(principal: Grant, permission: string) {
  return principal.permissions.includes('*') || principal.permissions.includes(permission);
}

export function canUseDevice(principal: Grant, id: string) {
  return principal.devices.includes('*') || principal.devices.includes(id);
}

export function historyAccess(grant: Grant) {
  return {
    owner: hasPermission(grant, '*') ? undefined : grant.subject,
    devices: grant.devices.includes('*') ? undefined : grant.devices,
  };
}

export function requirePermission(principal: Grant, permission: string) {
  if (!hasPermission(principal, permission)) throw new ApiError(403, 'FORBIDDEN');
}

export function requireDevice(principal: Grant, id: string) {
  if (!canUseDevice(principal, id)) throw new ApiError(404, 'DEVICE_NOT_FOUND');
}

function requireOwner(grant: Grant, owner: string | null, code: string) {
  if (owner !== null && owner !== grant.subject && !grant.permissions.includes('*'))
    throw new ApiError(404, code);
}

function requireMatch(actual: string, expected: string | undefined) {
  if (!expected) throw new ApiError(428, 'PRECONDITION_REQUIRED');
  if (expected !== actual) throw new ApiError(412, 'PRECONDITION_FAILED');
}

export class ApiData {
  readonly db: DatabaseSync;
  readonly artifactDir: string;
  private readonly bootstrapDigest?: string;

  constructor(directory: string, bootstrapToken?: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.artifactDir = join(directory, 'artifacts');
    mkdirSync(this.artifactDir, { recursive: true, mode: 0o700 });
    this.bootstrapDigest = bootstrapToken ? hash(bootstrapToken) : undefined;
    this.db = new DatabaseSync(join(directory, 'service.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY, subject TEXT NOT NULL, digest TEXT UNIQUE NOT NULL,
        permissions TEXT NOT NULL, devices TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS api_scripts (
        id TEXT PRIMARY KEY, owner TEXT, source TEXT NOT NULL, title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1, document TEXT NOT NULL, platforms TEXT NOT NULL,
        step_count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_conversations (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, device_id TEXT NOT NULL, platform TEXT NOT NULL,
        title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1, last_turn INTEGER NOT NULL DEFAULT 0, active_run TEXT
      );
      CREATE TABLE IF NOT EXISTS api_turns (
        conversation_id TEXT NOT NULL REFERENCES api_conversations(id) ON DELETE CASCADE,
        turn INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE, status TEXT, reason TEXT, finished_at TEXT,
        PRIMARY KEY(conversation_id, turn)
      );
      CREATE TABLE IF NOT EXISTS api_messages (
        conversation_id TEXT NOT NULL REFERENCES api_conversations(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, id TEXT NOT NULL, turn INTEGER NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, created_at TEXT NOT NULL, run_id TEXT NOT NULL, reply_requested INTEGER,
        PRIMARY KEY(conversation_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS api_conversation_steps (
        conversation_id TEXT NOT NULL REFERENCES api_conversations(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, turn INTEGER NOT NULL, document TEXT NOT NULL,
        PRIMARY KEY(conversation_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS api_checkpoints (
        conversation_id TEXT PRIMARY KEY REFERENCES api_conversations(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api_messages_turn ON api_messages(conversation_id,turn,role);
      CREATE INDEX IF NOT EXISTS api_scripts_created ON api_scripts(created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS api_conversations_created ON api_conversations(created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS api_conversations_device ON api_conversations(device_id,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS api_conversations_owner ON api_conversations(owner,device_id,created_at DESC,id DESC);
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(api_turns)').all().map(row => row.name);
      if (columns.includes('finished_at')) return;
      this.db.exec('ALTER TABLE api_turns ADD COLUMN reason TEXT; ALTER TABLE api_turns ADD COLUMN finished_at TEXT');
      // Only backfill evidence still on disk. A conversation can outlive its runs.
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_runs'").get())
        this.db.exec(`UPDATE api_turns AS t SET (reason,finished_at) =
          (SELECT r.reason,r.finishedAt FROM service_runs r WHERE r.id=t.run_id)
          WHERE t.status IS NOT NULL`);
    });
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  seedScripts() {
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO api_scripts
        (id, source, title, created_at, updated_at, document, platforms, step_count)
        VALUES (?, 'builtin', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title, document=excluded.document,
          platforms=excluded.platforms, step_count=excluded.step_count, updated_at=excluded.updated_at,
          revision=api_scripts.revision+1
        WHERE api_scripts.document!=excluded.document OR api_scripts.title!=excluded.title`);
      const now = timestamp();
      for (const [id, file, title] of builtinScripts) {
        const script = JSON.parse(readFileSync(join(bundledScripts, file + '.json'), 'utf8'));
        insert.run(id, title, now, now, JSON.stringify(script), JSON.stringify(platforms), script.steps.length);
      }
    });
  }

  issueToken(subject: string, access: string[], devices: string[]) {
    if (!/^[\w.@-]{1,100}$/.test(subject) || subject === 'local-admin') throw new ApiError(400, 'INVALID_SUBJECT');
    if (!access.length || access.some((scope) => !permissions.has(scope)))
      throw new ApiError(400, 'INVALID_PERMISSION');
    if (!devices.length || devices.some((id) => id !== '*' && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))
      throw new ApiError(400, 'INVALID_DEVICE_ID');
    const id = randomUUID(), token = 'omu_' + randomBytes(32).toString('base64url');
    this.db.prepare(`INSERT INTO api_tokens (id,subject,digest,permissions,devices,created_at)
       VALUES (?,?,?,?,?,?)`).run(id, subject, hash(token), JSON.stringify(access), JSON.stringify(devices), timestamp());
    return { id, subject, token, permissions: access, devices };
  }

  revokeToken(id: string) {
    if (!this.db.prepare('UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
      .run(timestamp(), id).changes) throw new ApiError(404, 'TOKEN_NOT_FOUND');
  }

  private grant(row: Token | undefined): Grant | undefined {
    return row && { subject: row.subject, tokenId: row.id, permissions: JSON.parse(row.permissions), devices: JSON.parse(row.devices) };
  }

  private bootstrapGrant(): Grant {
    return { subject: 'local-admin', tokenId: 'bootstrap:' + this.bootstrapDigest, permissions: ['*'], devices: ['*'] };
  }

  authenticate(authorization: string | undefined) {
    const token = /^Bearer ([!-~]+)$/i.exec(authorization ?? '')?.[1];
    if (!token || token.length > 512) throw new ApiError(401, 'UNAUTHORIZED');
    const digest = hash(token);
    if (this.bootstrapDigest &&
        timingSafeEqual(Buffer.from(this.bootstrapDigest, 'hex'), Buffer.from(digest, 'hex')))
      return this.bootstrapGrant();
    const grant = this.grant(this.db.prepare('SELECT * FROM api_tokens WHERE digest = ? AND revoked_at IS NULL')
      .get(digest) as Token | undefined);
    if (!grant) throw new ApiError(401, 'UNAUTHORIZED');
    return grant;
  }

  currentGrant(principal: Principal): Grant | undefined {
    if (this.bootstrapDigest && principal.subject === 'local-admin' &&
        principal.tokenId === 'bootstrap:' + this.bootstrapDigest) return this.bootstrapGrant();
    if (!principal.tokenId) return;
    return this.grant(this.db.prepare('SELECT * FROM api_tokens WHERE id = ? AND subject = ? AND revoked_at IS NULL')
      .get(principal.tokenId, principal.subject) as Token | undefined);
  }

  private scriptRow(grant: Grant, id: string): Script {
    const item = this.db.prepare('SELECT * FROM api_scripts WHERE id = ?').get(id) as Script | undefined;
    if (!item) throw new ApiError(404, 'SCRIPT_NOT_FOUND');
    requireOwner(grant, item.owner, 'SCRIPT_NOT_FOUND');
    return item;
  }

  private scriptSummary(item: Omit<Script, 'document' | 'owner' | 'revision'>) {
    return {
      id: item.id, title: item.title, source: item.source, archived: item.archived === 1,
      stepCount: item.step_count, platforms: JSON.parse(item.platforms),
      createdAt: item.created_at, updatedAt: item.updated_at,
    };
  }

  listScripts(grant: Grant, includeArchived: boolean, page: Pick<HistoryFilter, 'before' | 'limit'> = {}) {
    const query = new HistoryQuery(page, 'scripts');
    if (!includeArchived) query.add('archived=0');
    if (!hasPermission(grant, '*')) query.add('(owner IS NULL OR owner=?)', grant.subject);
    const rows = this.db.prepare(`
      SELECT id,title,source,archived,step_count,platforms,created_at,updated_at FROM api_scripts ${query.sql}
    `).all(...query.values) as Omit<Script, 'document' | 'owner' | 'revision'>[];
    return rows.map(item => this.scriptSummary(item));
  }

  // Do not search other users' libraries, even for administrators. Return
  // metadata only and defer reading the recording until a tool is called.
  namedScripts(grant: Grant, platform: Platform, name: string) {
    requirePermission(grant, 'scripts:read');
    const byId = /^script:[a-f0-9-]{36}$/i.test(name);
    const rows = this.db.prepare(`
      SELECT id,title,revision FROM api_scripts
      WHERE source='user' AND owner=? AND archived=0
        AND ${byId ? 'id' : 'trim(title)'}=? COLLATE NOCASE
        AND EXISTS (SELECT 1 FROM json_each(platforms) WHERE value=?)
      LIMIT 2
    `).all(grant.subject, byId ? name.slice(7) : name, platform) as Pick<Script, 'id' | 'title' | 'revision'>[];
    return rows;
  }

  recordedScript(grant: Grant, platform: Platform, id: string, revision: number) {
    requirePermission(grant, 'scripts:read');
    const item = this.scriptRow(grant, id);
    if (item.source !== 'user' || item.owner !== grant.subject || item.archived ||
        item.revision !== revision || !JSON.parse(item.platforms).includes(platform))
      throw new ApiError(409, 'SKILL_CHANGED');
    return JSON.parse(item.document) as unknown;
  }

  createScript(grant: Grant, title: string, document: { steps: unknown[] }, supported: Platform[]) {
    const id = randomUUID(), now = timestamp();
    this.db.prepare(`INSERT INTO api_scripts
      (id,owner,source,title,created_at,updated_at,document,platforms,step_count)
      VALUES (?,?,'user',?,?,?,?,?,?)`)
      .run(id, grant.subject, title, now, now, JSON.stringify(document), JSON.stringify(supported), document.steps.length);
    return this.getScript(grant, id);
  }

  getScript(grant: Grant, id: string) {
    const item = this.scriptRow(grant, id);
    return { summary: this.scriptSummary(item), etag: resourceTag(item) };
  }

  getScriptContent(grant: Grant, id: string, etag?: string) {
    const item = this.scriptRow(grant, id);
    const tag = contentTag(item.document);
    if (etag !== undefined) requireMatch(tag, etag);
    return { document: JSON.parse(item.document), etag: tag };
  }

  updateScript(grant: Grant, id: string, etag: string | undefined,
    change: { title?: string; script?: { steps: unknown[] }; archived?: boolean }, supported?: Platform[]) {
    return this.transaction(() => {
      const item = this.scriptRow(grant, id);
      if (item.source === 'builtin') throw new ApiError(409, 'BUILTIN_SCRIPT');
      requireMatch(resourceTag(item), etag);
      this.db.prepare(`UPDATE api_scripts SET title=?,archived=?,document=?,platforms=?,step_count=?,
          updated_at=?,revision=revision+1 WHERE id=?`)
        .run(change.title ?? item.title, change.archived === undefined ? item.archived : Number(change.archived),
          change.script ? JSON.stringify(change.script) : item.document,
          supported ? JSON.stringify(supported) : item.platforms,
          change.script?.steps.length ?? item.step_count, timestamp(), id);
      return this.getScript(grant, id);
    });
  }

  deleteScript(grant: Grant, id: string, etag: string | undefined) {
    this.transaction(() => {
      const item = this.scriptRow(grant, id);
      if (item.source === 'builtin') throw new ApiError(409, 'BUILTIN_SCRIPT');
      requireMatch(resourceTag(item), etag);
      this.db.prepare('DELETE FROM api_scripts WHERE id = ?').run(id);
    });
  }

  private conversationRow(grant: Grant, id: string) {
    const item = this.db.prepare('SELECT * FROM api_conversations WHERE id = ?').get(id) as Conversation | undefined;
    if (!item || !canUseDevice(grant, item.device_id)) throw new ApiError(404, 'CONVERSATION_NOT_FOUND');
    requireOwner(grant, item.owner, 'CONVERSATION_NOT_FOUND');
    return item;
  }

  private conversationSummary(item: Conversation, counts?: { messages: number; steps: number }) {
    const { messages, steps } = counts ?? this.db.prepare(
      `SELECT (SELECT COUNT(*) FROM api_messages WHERE conversation_id = ?) AS messages,
          (SELECT COUNT(*) FROM api_conversation_steps WHERE conversation_id = ?) AS steps`,
    ).get(item.id, item.id) as { messages: number; steps: number };
    return {
      id: item.id, deviceId: item.device_id, title: item.title, createdAt: item.created_at,
      updatedAt: item.updated_at, lastTurn: item.last_turn, messageCount: messages,
      recordedStepCount: steps, activeRunId: item.active_run ?? undefined,
    };
  }

  listConversations(grant: Grant, deviceId?: string, page: Pick<HistoryFilter, 'before' | 'limit'> = {}) {
    const query = new HistoryQuery({ ...page, deviceId, ...historyAccess(grant) }, 'conversations');
    const rows = this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM api_messages WHERE conversation_id=c.id) AS messages,
        (SELECT COUNT(*) FROM api_conversation_steps WHERE conversation_id=c.id) AS steps
      FROM api_conversations c ${query.sql}
    `).all(...query.values) as (Conversation & { messages: number; steps: number })[];
    return rows.map(item => this.conversationSummary(item, item));
  }

  createConversation(grant: Grant, device: { id: string; platform: Platform }, title = '') {
    requireDevice(grant, device.id);
    const id = randomUUID(), now = timestamp();
    this.db.prepare(`INSERT INTO api_conversations (id,owner,device_id,platform,title,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, grant.subject, device.id, device.platform, title, now, now);
    return this.getConversation(grant, id);
  }

  getConversation(grant: Grant, id: string) {
    const item = this.conversationRow(grant, id);
    return { summary: this.conversationSummary(item), etag: resourceTag(item) };
  }

  renameConversation(grant: Grant, id: string, etag: string | undefined, title: string) {
    return this.transaction(() => {
      const item = this.conversationRow(grant, id);
      requireMatch(resourceTag(item), etag);
      if (item.active_run) throw new ApiError(409, 'CONVERSATION_BUSY');
      this.db.prepare('UPDATE api_conversations SET title=?,updated_at=?,revision=revision+1 WHERE id=?')
        .run(title, timestamp(), id);
      return this.getConversation(grant, id);
    });
  }

  deleteConversation(grant: Grant, id: string, etag: string | undefined) {
    this.transaction(() => {
      const item = this.conversationRow(grant, id);
      requireMatch(resourceTag(item), etag);
      if (item.active_run) throw new ApiError(409, 'CONVERSATION_BUSY');
      this.db.prepare('DELETE FROM api_conversations WHERE id = ?').run(id);
    });
  }

  listTurns(grant: Grant, id: string, before: number, limit: number) {
    this.conversationRow(grant, id);
    // A manual action may also belong to the conversation but has no user message.
    const rows = this.db.prepare(`
      SELECT t.turn, t.run_id AS runId, COALESCE(t.status, r.status, 'unknown') AS status,
        t.reason, t.finished_at AS finishedAt, u.created_at AS startedAt,
        u.content AS user, a.content AS assistant, a.reply_requested AS replyRequested
      FROM api_turns t
      JOIN api_messages u ON u.conversation_id=t.conversation_id AND u.turn=t.turn AND u.role='user'
      LEFT JOIN api_messages a ON a.conversation_id=t.conversation_id AND a.turn=t.turn AND a.role='assistant'
      LEFT JOIN service_runs r ON t.status IS NULL AND r.id=t.run_id
      WHERE t.conversation_id=? AND t.turn<? ORDER BY t.turn DESC LIMIT ?
    `).all(id, before, limit);
    return rows.map(row => ({
      turn: Number(row.turn), runId: row.runId, status: row.status, startedAt: row.startedAt,
      reason: row.reason ?? undefined, finishedAt: row.finishedAt ?? undefined,
      user: row.user, assistant: row.assistant ?? undefined,
      replyRequested: row.replyRequested === null ? undefined : row.replyRequested === 1,
    }));
  }

  listMessages(grant: Grant, id: string, after = 0, limit = -1) {
    this.conversationRow(grant, id);
    return (this.db.prepare(`SELECT * FROM api_messages WHERE conversation_id=? AND sequence>?
      ORDER BY sequence LIMIT ?`).all(id, after, limit) as Message[])
      .map((item) => ({
        id: item.id, sequence: item.sequence, turn: item.turn, role: item.role, content: item.content,
        createdAt: item.created_at, runId: item.run_id,
        replyRequested: item.reply_requested === null ? undefined : item.reply_requested === 1,
      }));
  }

  private insertMessage(id: string, turn: number, runId: string, role: 'user' | 'assistant',
    content: string, replyRequested?: boolean) {
    const { next } = this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS next FROM api_messages WHERE conversation_id = ?')
      .get(id) as { next: number };
    this.db.prepare('INSERT INTO api_messages VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, next, randomUUID(), turn, role, content, timestamp(), runId, replyRequested === undefined ? null : Number(replyRequested));
    return next;
  }

  beginConversation(grant: Grant, request: { kind: string; input: Json },
    device: { id: string; platform: Platform }, runId: string) {
    requirePermission(grant, 'conversations:write');
    const message = request.kind === 'chat' ? String(request.input.message).trim() : undefined;
    const requestId = request.input.conversationId as string | undefined;
    if (request.kind === 'chat' && !message) throw new ApiError(422, 'INVALID_MESSAGE');
    if (!requestId && request.kind !== 'chat') throw new ApiError(422, 'INVALID_CONVERSATION');
    const id = requestId ?? this.createConversation(grant, device, message?.slice(0, 64)).summary.id;
    const item = this.conversationRow(grant, id);
    if (item.device_id !== device.id) throw new ApiError(409, 'CONVERSATION_DEVICE_MISMATCH');
    if (requestId) requireMatch(resourceTag(item), request.input.conversationETag as string | undefined);
    if (item.active_run) throw new ApiError(409, 'CONVERSATION_BUSY');
    const turn = item.last_turn + 1;
    this.db.prepare('INSERT INTO api_turns (conversation_id,turn,run_id) VALUES (?,?,?)').run(id, turn, runId);
    this.db.prepare(`UPDATE api_conversations SET last_turn=?,active_run=?,updated_at=?,revision=revision+1 WHERE id=?`)
      .run(turn, runId, timestamp(), id);
    if (message) this.insertMessage(id, turn, runId, 'user', message);
    const { count } = this.db.prepare('SELECT COUNT(*) AS count FROM api_conversation_steps WHERE conversation_id = ?')
      .get(id) as { count: number };
    return { id, turn, remainingSteps: maxScriptSteps - count };
  }

  // Read the history at execution time so queued jobs don't duplicate a long conversation in SQLite.
  conversationDialogue(grant: Grant, id: string, turn: number, contextBytes?: number) {
    this.conversationRow(grant, id);
    const dialogue = new Map<number, { user: string; assistant?: string; reason?: string }>();
    const rows = this.db.prepare(`
      SELECT m.turn,m.role,m.content,r.reason FROM api_messages m LEFT JOIN api_turns r ON r.run_id=m.run_id
      WHERE m.conversation_id=? AND m.turn<? ORDER BY m.sequence DESC LIMIT ?
    `).iterate(id, turn, contextBytes === undefined ? 16 : -1);
    const previousMessages = [];
    let remaining = contextBytes ?? Infinity;
    for (const row of rows) {
      const item = row as { turn: number; role: string; content: string; reason: string | null };
      remaining -= Buffer.byteLength(JSON.stringify(item));
      if (remaining < 0) break;
      previousMessages.push(item);
    }
    for (const item of previousMessages.reverse()) {
      if (item.role === 'user') dialogue.set(item.turn, { user: item.content });
      else {
        const entry = dialogue.get(item.turn);
        if (entry) {
          entry.assistant = item.content;
          if (item.reason) entry.reason = item.reason;
        }
      }
    }
    return [...dialogue.values()];
  }

  checkpoint(id: string, runId: string, state: Checkpoint) {
    const changed = this.db.prepare(`
      INSERT INTO api_checkpoints(conversation_id,run_id,body)
      SELECT id,active_run,? FROM api_conversations WHERE id=? AND active_run=?
      ON CONFLICT(conversation_id) DO UPDATE SET run_id=excluded.run_id, body=excluded.body
    `).run(JSON.stringify(state), id, runId);
    if (!changed.changes) throw new ApiError(409, 'CONVERSATION_BUSY');
  }

  // Older chat workers saved review=true before the driver's preflight.
  // Only a first, native Back interrupted by an ordinary lock has a receipt
  // that rules out dispatch here. Missing or expired service data is unsafe.
  private lockedBeforeBack(item: Conversation, runId: string, turn: number, state: Checkpoint) {
    if (state.collection || item.platform === 'ios' || state.review !== true || state.lastAction !== undefined ||
        !isDeepStrictEqual(state.attempted, []) || !isDeepStrictEqual(state.notes, []) || !state.goals) return false;
    const plan = new ConversationGoals(state.request, item.platform);
    const initial = plan.snapshot();
    if (!plan.allowAutomaticRows || !initial?.collection || initial.remaining.length !== 2 ||
        state.goals.collectionApp?.name !== plan.collectionAppName ||
        !isDeepStrictEqual({ ...initial, collectionApp: undefined }, { ...state.goals, collectionApp: undefined }))
      return false;
    if (this.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
        AND name IN ('service_runs','service_events','service_confirmed_steps')`).get()?.n !== 3) return false;
    const run = this.db.prepare(`
      SELECT request, result, lastEventId FROM service_runs WHERE id=? AND conversationId=? AND deviceId=? AND owner=?
        AND kind='chat' AND status='needs_review' AND reason='DEVICE_LOCKED' AND cancelRequestedAt IS NULL
        AND cleanupError IS NULL AND NOT EXISTS (SELECT 1 FROM service_confirmed_steps WHERE runId=service_runs.id)
    `).get(runId, item.id, item.device_id, item.owner);
    if (!run) return false;
    try {
      const request = JSON.parse(String(run.request)), result = JSON.parse(String(run.result));
      const frame = result?.frame, screen = frame?.screenState, skills = frame?.availableSkills;
      if (request?.kind !== 'chat' || request.input?.record === false || request.input?.message !== state.request ||
          result?.kind !== 'chat' || result.conversationId !== item.id || result.turn !== turn ||
          result.confirmedStepCount !== 0 || frame?.blockedReason !== 'DEVICE_LOCKED' || !frame.stable ||
          !Array.isArray(frame.controls) || frame.controls.some((c: Json) => c.secret || c.editable) ||
          screen?.lock !== 'swipe' || !['awake', 'asleep'].includes(screen.power) ||
          !Array.isArray(skills) || !skills.includes('ensureDeviceReady') || !skills.includes('dismissLockScreen') ||
          (screen.power === 'asleep' && !skills.includes('wakeScreen'))) return false;
      let sequence = 0, blocked = false;
      for (const event of this.db.prepare('SELECT * FROM service_events WHERE runId=? ORDER BY sequence').iterate(runId)) {
        if (event.sequence !== ++sequence || event.type === 'step.result') return false;
        if (event.type !== 'run.progress') continue;
        const data = JSON.parse(String(event.data));
        if (blocked) return false;
        if (data.name === 'back' && data.status === 'DEVICE_LOCKED') blocked = true;
        else if (data.status !== 'observed' && !(data.name === 'activity' && data.status === undefined)) return false;
      }
      return blocked && sequence === run.lastEventId;
    } catch { return false; }
  }

  navigationAnchors(grant: Grant, id: string, app: string) {
    if (!hasPermission(grant, 'conversations:read')) return [];
    const item = this.conversationRow(grant, id);
    if (item.owner !== grant.subject) return [];
    // Reuse the retained recordings directly. Deleting history removes the
    // associated suggestions and there is no separate cache to invalidate.
    const rows = this.db.prepare(`
      SELECT s.document FROM api_conversation_steps s
      JOIN api_turns t ON t.conversation_id=s.conversation_id AND t.turn=s.turn
      JOIN api_conversations c ON c.id=s.conversation_id
      WHERE c.owner=? AND c.device_id=? AND t.status='succeeded'
        AND json_extract(s.document,'$.action')='tapImage' AND json_extract(s.document,'$.inApp')=?
      ORDER BY t.finished_at DESC, s.sequence LIMIT 48
    `).all(item.owner, item.device_id, app);
    const results: NavigationAnchor[] = [];
    for (const row of rows) {
      const candidate = navigationAnchor(JSON.parse(String(row.document)));
      if (candidate && !results.some(r => r.anchor.rgb === candidate.anchor.rgb)) results.push(candidate);
      if (results.length >= 6) break;
    }
    return results;
  }

  previousCheckpoint(grant: Grant, id: string, turn: number): Checkpoint | undefined {
    const item = this.conversationRow(grant, id);
    // Manual actions may occur between the paused chat and its continuation.
    // Never skip over a newer user request, even if it has no checkpoint.
    const row = this.db.prepare(`
      SELECT m.content,m.run_id,m.turn,t.status,t.reason,c.body FROM api_messages m
      JOIN api_turns t ON m.run_id=t.run_id
      LEFT JOIN api_checkpoints c ON c.conversation_id=m.conversation_id AND c.run_id=m.run_id
      WHERE m.conversation_id=? AND m.turn<? AND m.role='user' ORDER BY m.turn DESC LIMIT 1
    `).get(id, turn);
    if (!row || row.status === 'succeeded') return;
    // Older builds paused before dispatch. Resume from the last observation on an explicit continuation.
    if (row.reason === 'ACTION_NOT_AUTHORIZED')
      return { request: String(row.content), ...(row.body ? JSON.parse(String(row.body)) as Checkpoint : {}), review: false };
    if (['ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED', 'RESUME_REVIEW_REQUIRED']
      .includes(String(row.reason))) return { request: String(row.content), review: true };
    // A hard service timeout can race the final turn deadline. Preserve the
    // same review gate as interruption, including a missing/in-flight snapshot.
    if (row.status !== 'needs_review' && row.status !== 'cancelled' &&
        row.reason !== 'RUN_INTERRUPTED' && row.reason !== 'RUN_TIMEOUT') return;
    if (row.body) {
      const state = JSON.parse(String(row.body)) as Checkpoint;
      if (row.status === 'needs_review' && row.reason === 'DEVICE_LOCKED' && row.turn === turn - 1 &&
          row.content === state.request && this.lockedBeforeBack(item, String(row.run_id), row.turn, state))
        return { ...state, review: false };
      return state;
    }
    // Preparation can pause before the first observation.
    if (['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN'].includes(String(row.reason)))
      return { request: String(row.content) };
    return { request: String(row.content), review: true };
  }

  recordTouch(grant: Grant, device: { id: string; platform: Platform }, conversationId: string,
    conversationETag: string, step: unknown) {
    return this.transaction(() => {
      const runId = randomUUID();
      const { id, turn } = this.beginConversation(grant, {
        kind: 'step', input: { conversationId, conversationETag },
      }, device, runId);
      this.recordConversationStep({ id, turn, runId, step });
      this.completeConversation({ id, turn, runId, status: 'succeeded' });
      return this.getConversation(grant, id).etag;
    });
  }

  recordConversationStep(change: { id: string; turn: number; runId: string; step: unknown }) {
    const item = this.db.prepare('SELECT active_run FROM api_conversations WHERE id = ?').get(change.id) as
      { active_run: string | null } | undefined;
    if (item?.active_run !== change.runId) throw new ApiError(409, 'CONVERSATION_BUSY');
    const { next } = this.db.prepare(`SELECT COALESCE(MAX(sequence),0)+1 AS next
      FROM api_conversation_steps WHERE conversation_id = ?`).get(change.id) as { next: number };
    if (next > maxScriptSteps) throw new ApiError(409, 'RECORDING_FULL');
    this.db.prepare('INSERT INTO api_conversation_steps VALUES (?,?,?,?)')
      .run(change.id, next, change.turn, JSON.stringify(change.step));
    this.db.prepare('UPDATE api_conversations SET updated_at=?,revision=revision+1 WHERE id=?')
      .run(timestamp(), change.id);
  }

  completeConversation(change: { id: string; turn: number; runId: string; status: string; reason?: string; answer?: string; replyRequested?: boolean }) {
    const finished = timestamp();
    const updated = this.db.prepare(`UPDATE api_conversations SET active_run=NULL,updated_at=?,revision=revision+1
      WHERE id=? AND active_run=?`).run(finished, change.id, change.runId);
    if (!updated.changes) return;
    if (change.status === 'succeeded')
      this.db.prepare('DELETE FROM api_checkpoints WHERE conversation_id=? AND run_id=?').run(change.id, change.runId);
    this.db.prepare('UPDATE api_turns SET status=?,reason=?,finished_at=? WHERE conversation_id=? AND turn=? AND run_id=?')
      .run(change.status, change.reason ?? null, finished, change.id, change.turn, change.runId);
    if (change.answer) return this.insertMessage(change.id, change.turn, change.runId, 'assistant',
      change.answer, change.replyRequested);
  }

  conversationRecording(grant: Grant, id: string, throughTurn?: number) {
    const item = this.conversationRow(grant, id);
    const { turn } = this.db.prepare(`SELECT MAX(turn) AS turn FROM api_turns
      WHERE conversation_id=? AND status IS NOT NULL`).get(id) as { turn: number | null };
    if (throughTurn !== undefined && (turn === null || throughTurn > turn))
      throw new ApiError(422, 'TURN_NOT_COMPLETED');
    const rows = this.db.prepare(`SELECT document FROM api_conversation_steps
      WHERE conversation_id=? AND turn<=? ORDER BY sequence`).all(id, throughTurn ?? turn ?? 0) as { document: string }[];
    if (!rows.length) throw new ApiError(404, 'RECORDING_NOT_FOUND');
    return { platform: item.platform, steps: rows.map((row) => JSON.parse(row.document)) };
  }

  close() {
    this.db.close();
  }
}
