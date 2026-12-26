import type { DatabaseSync } from 'node:sqlite';
import { kinds, type RunKind } from '../shared/runs.js';
export { kinds, type RunKind };
import { HistoryQuery, type HistoryFilter } from './history-query.js';

export interface RunData {
  db: DatabaseSync;
  transaction<T>(work: () => T): T;
}
export type RunStatus = 'queued' | 'running' | 'cancelling' |
  'succeeded' | 'failed' | 'cancelled';
export type TerminalStatus = Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'>;
export const terminal = (status: RunStatus): status is TerminalStatus =>
  ['succeeded', 'failed', 'cancelled'].includes(status);
export const active = "('queued','running','cancelling')";
export const clock = () => new Date().toISOString();
export class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, detail?: string) {
    super(detail ? code + ': ' + detail : code);
  }
}

export type RunResult = {
  status: TerminalStatus; reason?: string; result?: Record<string, unknown>;
  cleanupError?: string;
};
export type RunRow = {
  id: string; owner: string; deviceId: string; kind: RunKind; status: RunStatus;
  title: string | null;
  principal: string; request: string; job: string;
  createdAt: string; startedAt: string | null; deadlineAt: string | null;
  finishedAt: string | null; cancelRequestedAt: string | null;
  queueUntil: number | null; lastEventId: number;
  conversationId: string | null; result: string | null; reason: string | null; cleanupError: string | null;
};
type EventType = 'run.status' | 'run.progress' | 'step.result' | 'message.completed' | 'artifact.available';
type RunEvent = { sequence: number; type: EventType; at: string; data: Record<string, unknown> };
export const artifactKinds = ['screenshot', 'layout', 'report'] as const;
export type ArtifactKind = typeof artifactKinds[number];
export type MediaType = 'image/png' | 'application/json' | 'application/xml';
export type Artifact = {
  id: string; kind: ArtifactKind; mediaType: MediaType; url: string; createdAt: string;
  expiresAt?: string; observationId?: string; observedAt?: string;
};

export type RunFilter = HistoryFilter & {
  status?: string;
  view?: 'workbench';
  activeOnly?: boolean;
};

function json<T>(value: string): T {
  return JSON.parse(value) as T;
}

export class RunStore {
  readonly transientInputs = new Map<string, unknown>();
  private readonly manualReceipts = new Map<string, Record<string, unknown>>();
  private readonly db: DatabaseSync;
  private readonly tx: RunData['transaction'];

  constructor(data: RunData) {
    this.db = data.db;
    this.tx = data.transaction.bind(data);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS service_devices (
        id TEXT PRIMARY KEY, platform TEXT NOT NULL, hardware TEXT, UNIQUE(platform, hardware)
      );
      CREATE TABLE IF NOT EXISTS service_anti_idle (
        scope TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS service_routes (
        deviceId TEXT NOT NULL REFERENCES service_devices(id), platform TEXT NOT NULL, alias TEXT NOT NULL,
        native TEXT NOT NULL, present INTEGER NOT NULL, conflict INTEGER NOT NULL, seenAt TEXT NOT NULL,
        PRIMARY KEY (platform, alias)
      );
      CREATE INDEX IF NOT EXISTS service_routes_device ON service_routes(deviceId);
      CREATE TABLE IF NOT EXISTS service_runs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, deviceId TEXT NOT NULL REFERENCES service_devices(id),
        kind TEXT NOT NULL, status TEXT NOT NULL, title TEXT, principal TEXT NOT NULL, request TEXT NOT NULL, job TEXT NOT NULL,
        createdAt TEXT NOT NULL, startedAt TEXT, finishedAt TEXT, deadlineAt TEXT, cancelRequestedAt TEXT,
        queueUntil INTEGER, lastEventId INTEGER NOT NULL DEFAULT 0, conversationId TEXT, result TEXT,
        reason TEXT, cleanupError TEXT
      );
      CREATE INDEX IF NOT EXISTS service_runs_device ON service_runs(deviceId, status);
      CREATE INDEX IF NOT EXISTS service_runs_created ON service_runs(createdAt DESC,id DESC);
      CREATE INDEX IF NOT EXISTS service_runs_owner_created ON service_runs(owner,createdAt DESC,id DESC);
      CREATE INDEX IF NOT EXISTS service_runs_device_created ON service_runs(deviceId,createdAt DESC,id DESC);
      CREATE INDEX IF NOT EXISTS service_runs_owner_device_created ON service_runs(owner,deviceId,createdAt DESC,id DESC);
      CREATE INDEX IF NOT EXISTS service_runs_queue ON service_runs(createdAt) WHERE status='queued';
      CREATE TABLE IF NOT EXISTS service_idempotency (
        subject TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, runId TEXT NOT NULL REFERENCES service_runs(id),
        PRIMARY KEY (subject, key)
      );
      CREATE TABLE IF NOT EXISTS service_expired_runs (
        subject TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, runId TEXT NOT NULL,
        finishedAt TEXT NOT NULL, PRIMARY KEY (subject,key)
      );
      CREATE INDEX IF NOT EXISTS service_expired_runs_age ON service_expired_runs(finishedAt);
      CREATE TABLE IF NOT EXISTS service_events (
        runId TEXT NOT NULL REFERENCES service_runs(id), sequence INTEGER NOT NULL, type TEXT NOT NULL,
        at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (runId, sequence)
      );
      CREATE TABLE IF NOT EXISTS service_artifacts (
        runId TEXT NOT NULL REFERENCES service_runs(id), id TEXT NOT NULL, metadata TEXT NOT NULL,
        file TEXT NOT NULL, expiresAt TEXT, purgedAt TEXT, retryAt TEXT, PRIMARY KEY (runId, id)
      );
      CREATE TABLE IF NOT EXISTS service_observations (
        id TEXT PRIMARY KEY, deviceId TEXT NOT NULL REFERENCES service_devices(id), at INTEGER NOT NULL,
        expires INTEGER NOT NULL, before TEXT NOT NULL, view TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS service_owned_sessions (
        runId TEXT PRIMARY KEY, deviceId TEXT NOT NULL REFERENCES service_devices(id),
        descriptor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS service_acknowledgements (
        id TEXT PRIMARY KEY, deviceId TEXT NOT NULL REFERENCES service_devices(id), principal TEXT NOT NULL,
        observationId TEXT NOT NULL, body TEXT NOT NULL
      );
      UPDATE service_events SET data=json_set(data,'$.status','running')
        WHERE type='run.status' AND json_extract(data,'$.status')='starting';
      UPDATE service_runs SET status='running' WHERE status='starting';
      UPDATE service_runs SET status='failed'
        WHERE status IS NOT NULL AND status NOT IN ('queued','running','cancelling','succeeded','failed','cancelled');
      UPDATE service_events SET data=json_set(data,'$.status','failed')
        WHERE type='run.status' AND json_extract(data,'$.status') IS NOT NULL
        AND json_extract(data,'$.status') NOT IN ('queued','running','cancelling','succeeded','failed','cancelled');
    `);
  }

  queued() {
    return this.db.prepare(`
      SELECT id,deviceId,queueUntil FROM service_runs WHERE status='queued' ORDER BY createdAt,rowid
    `).all() as Pick<RunRow, 'id' | 'deviceId' | 'queueUntil'>[];
  }

  runRow(id: string) {
    const row = this.db.prepare('SELECT * FROM service_runs WHERE id = ?').get(id);
    if (!row) throw new ServiceError(404, 'UNKNOWN_RUN');
    return row as unknown as RunRow;
  }

  summary(row: RunRow) {
    return {
      id: row.id, deviceId: row.deviceId, kind: row.kind, status: row.status,
      title: row.title ?? undefined,
      createdAt: row.createdAt, startedAt: row.startedAt ?? undefined,
      deadlineAt: row.deadlineAt ?? undefined, finishedAt: row.finishedAt ?? undefined,
      cancelRequestedAt: row.cancelRequestedAt ?? undefined,
      conversationId: row.conversationId ?? undefined, lastEventId: row.lastEventId,
    };
  }

  getRunOwner(id: string): string | undefined {
    const value = this.db.prepare('SELECT owner FROM service_runs WHERE id = ? AND kind IN (SELECT value FROM json_each(?))')
      .get(id, JSON.stringify(kinds))?.owner;
    return typeof value === 'string' ? value : undefined;
  }

  getRun(id: string) {
    const row = this.runRow(id);
    if (!kinds.includes(row.kind)) throw new ServiceError(404, 'UNKNOWN_RUN');
    const result = row.result ? json<Record<string, unknown>>(row.result) : undefined;
    if (result) Object.assign(result, this.manualReceipts.get(id));
    const artifacts = this.db.prepare('SELECT metadata FROM service_artifacts WHERE runId = ? ORDER BY rowid')
      .all(id).map((item) => json<Artifact>(String(item.metadata)))
      .filter(item => artifactKinds.includes(item.kind));
    return {
      ...this.summary(row),
      result,
      reason: row.reason ?? undefined, cleanupError: row.cleanupError ?? undefined, artifacts,
    };
  }

  head(id: string) {
    const row = this.db.prepare('SELECT owner,deviceId,status,lastEventId FROM service_runs WHERE id=?').get(id);
    if (!row) throw new ServiceError(404, 'UNKNOWN_RUN');
    return row as Pick<RunRow, 'owner' | 'deviceId' | 'status' | 'lastEventId'>;
  }

  listRuns(filter: RunFilter = {}) {
    const query = new HistoryQuery(filter, 'runs');
    if (filter.status) query.add('status=?', filter.status);
    if (filter.view === 'workbench') query.add("kind IN ('agent','chat','replay')");
    else query.add('kind IN (SELECT value FROM json_each(?))', JSON.stringify(kinds));
    if (filter.activeOnly) query.add(`status IN ${active}`);
    return this.db.prepare(`
      SELECT id,deviceId,kind,status,title,createdAt,startedAt,deadlineAt,finishedAt,cancelRequestedAt,
             conversationId,lastEventId FROM service_runs ${query.sql}
    `).all(...query.values).map(row => this.summary(row as unknown as RunRow));
  }

  events(id: string, after = 0, limit = 50) {
    const run = this.head(id);
    const first = this.db.prepare('SELECT MIN(sequence) AS first FROM service_events WHERE runId = ?')
      .get(id)?.first;
    if (after < (typeof first === 'number' ? first - 1 : run.lastEventId))
      throw new ServiceError(410, 'EVENT_CURSOR_EXPIRED');
    const page = this.db.prepare(`
      SELECT sequence,type,at,data FROM service_events WHERE runId = ? AND sequence > ?
        AND (type != 'artifact.available' OR json_extract(data,'$.kind') IN (SELECT value FROM json_each(?)))
      ORDER BY sequence LIMIT ?
    `).all(id, after, JSON.stringify(artifactKinds), limit + 1);
    const items: RunEvent[] = page.slice(0, limit).map((item) => ({
      sequence: Number(item.sequence), type: item.type as EventType,
      at: String(item.at), data: json<Record<string, unknown>>(String(item.data)),
    }));
    return { items, lastEventId: run.lastEventId, nextAfter: page.length > limit ? items.at(-1)?.sequence : undefined };
  }

  event(id: string, type: EventType, data: Record<string, unknown>) {
    const next = Number(this.db.prepare(
      'UPDATE service_runs SET lastEventId = lastEventId + 1 WHERE id = ? RETURNING lastEventId',
    ).get(id)?.lastEventId);
    this.db.prepare('INSERT INTO service_events(runId,sequence,type,at,data) VALUES(?,?,?,?,?)')
      .run(id, next, type, clock(), JSON.stringify(data));
  }

  requestStop(id: string, cause: 'CANCELLED' | 'RUN_TIMEOUT', onQueued?: (row: RunRow) => void) {
    this.tx(() => {
      // Only a user cancellation can finish a queued run. A running worker
      // retains the lock until the last dispatch and cleanup have settled.
      const when = cause === 'CANCELLED' ? clock() : null;
      const changed = this.db.prepare(`
        UPDATE service_runs SET status='cancelling',cancelRequestedAt=?
        WHERE id=? AND (status='running' OR
          (status='cancelling' AND cancelRequestedAt IS NULL AND ? IS NOT NULL))
      `).run(when, id, when).changes;
      if (changed) {
        this.event(id, 'run.status', { status: 'cancelling', reason: when ? undefined : cause });
      } else if (onQueued && when && this.db.prepare(`
        UPDATE service_runs SET cancelRequestedAt=? WHERE id=? AND status='queued'
      `).run(when, id).changes) {
        onQueued(this.runRow(id));
      } else {
        this.head(id); // Preserve UNKNOWN_RUN for a missing id, and ignore a repeated stop.
      }
    });
  }

  // Finish the conversation in the same transaction as its run.
  finishInTransaction(id: string, result: RunResult, publish: (final: RunResult) => void) {
    const row = this.db.prepare('SELECT status,cancelRequestedAt FROM service_runs WHERE id=?').get(id);
    if (!row || terminal(row.status as RunStatus)) return false;
    if (row.cancelRequestedAt && result.status !== 'failed')
      result = { ...result, status: 'cancelled', reason: 'CANCELLED' };
    // Closing the driver can fail or receive a cancellation after the chat
    // has already prepared a timeout result. Keep the answer for review.
    if (result.result?.autoContinuable && (row.cancelRequestedAt || result.status === 'cancelled' || result.cleanupError)) {
      const chat = { ...result.result };
      delete chat.autoContinuable;
      result = { ...result, result: chat };
    }
    // The authoring window owns the only draft. Never archive typed values
    // or sampled image patches with the run, even when the window disconnects.
    const { skillStep, skillList, skillLaunch, ...receipt } = result.result ?? {};
    const changed = this.db.prepare(`
      UPDATE service_runs SET status=?,finishedAt=?,result=?,reason=?,cleanupError=?
      WHERE id=? AND status IN ${active}
    `).run(result.status, clock(), result.result ? JSON.stringify(receipt) : null,
      result.reason ?? null, result.cleanupError ?? null, id).changes;
    if (!changed) return false;
    publish(result);
    this.event(id, 'run.status', { status: result.status, reason: result.reason });
    this.transientInputs.delete(id);
    if (skillStep && result.status === 'succeeded') {
      this.manualReceipts.set(id, { skillStep, skillList, skillLaunch });
      setTimeout(() => this.manualReceipts.delete(id), 60_000).unref();
    }
    return true;
  }

  claim(id: string, deadline?: string) {
    this.tx(() => {
      const now = Date.now();
      const claimed = this.db.prepare(`
        UPDATE service_runs SET status='running', startedAt=?, deadlineAt=?
        WHERE id=? AND status='queued' AND cancelRequestedAt IS NULL
          AND (queueUntil IS NULL OR queueUntil > ?)
      `).run(new Date(now).toISOString(), deadline ?? null, id, now).changes;
      if (!claimed) throw Error(this.head(id).status === 'queued' ? 'QUEUE_TIMEOUT' : 'CANCELLED');
      this.event(id, 'run.status', { status: 'running' });
    });
  }
}
