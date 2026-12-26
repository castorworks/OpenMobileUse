import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { active, artifactKinds, clock, ServiceError, type Artifact, type ArtifactKind, type MediaType, type RunData, type RunStore } from './run-store.js';

type ArtifactRow = { metadata: string; file: string; expiresAt: string | null; purgedAt: string | null };
type Retention = { eventRetentionMs: number; runRetentionMs: number; runHistoryLimit?: number };

export class ArtifactStore {
  private readonly db: RunData['db'];
  private readonly tx: RunData['transaction'];
  private cursor: [string, string] = ['', ''];
  private countCursor: [string, string] = ['', ''];

  constructor(data: RunData, private readonly store: RunStore, private readonly artifactDir: string,
    private readonly screenshotRetentionMs: number) {
    this.db = data.db;
    this.tx = data.transaction.bind(data);
    this.tx(() => {
      const columns = this.db.prepare('PRAGMA table_info(service_artifacts)').all().map(row => row.name);
      if (!columns.includes('expiresAt')) this.db.exec(`
        ALTER TABLE service_artifacts ADD COLUMN expiresAt TEXT;
        ALTER TABLE service_artifacts ADD COLUMN purgedAt TEXT;
        ALTER TABLE service_artifacts ADD COLUMN retryAt TEXT;
        UPDATE service_artifacts SET expiresAt=json_extract(metadata,'$.expiresAt');
      `);
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS service_artifacts_due ON service_artifacts(expiresAt)
          WHERE purgedAt IS NULL AND expiresAt IS NOT NULL;
        CREATE INDEX IF NOT EXISTS service_runs_finished ON service_runs(finishedAt,id);
        CREATE INDEX IF NOT EXISTS service_events_age ON service_events(at);
        CREATE INDEX IF NOT EXISTS service_observations_age ON service_observations(expires);
        CREATE INDEX IF NOT EXISTS service_idempotency_run ON service_idempotency(runId);
      `);
    });
  }

  async initialize() {
    await mkdir(this.artifactDir, { recursive: true, mode: 0o700 });
  }

  async save(
    runId: string, kind: ArtifactKind, mediaType: MediaType, data: Buffer | string,
    fields: Pick<Artifact, 'observationId' | 'observedAt'> = {},
    attach?: () => void,
  ) {
    const artifact = await this.write(runId, kind, mediaType, data, fields);
    try {
      this.tx(() => {
        this.publish(runId, artifact);
        attach?.();
      });
    } catch (error) {
      await rm(join(this.artifactDir, artifact.id), { force: true }).catch(() => {});
      throw error;
    }
    return artifact;
  }

  private async write(
    runId: string, kind: ArtifactKind, mediaType: MediaType, data: Buffer | string,
    fields: Pick<Artifact, 'observationId' | 'observedAt'> = {},
  ): Promise<Artifact> {
    const id = randomUUID();
    const createdAt = clock();
    const metadata: Artifact = {
      id, kind, mediaType, createdAt, url: '/api/runs/' + runId + '/artifacts/' + id,
      expiresAt: kind === 'screenshot' || kind === 'layout'
        ? new Date(Date.now() + this.screenshotRetentionMs).toISOString() : undefined,
      ...fields,
    };
    const file = join(this.artifactDir, id);
    const temporary = file + '.tmp';
    try {
      await writeFile(temporary, data, { mode: 0o600, flag: 'wx', flush: true });
      await rename(temporary, file);
    } catch (error) {
      await Promise.allSettled([rm(temporary, { force: true }), rm(file, { force: true })]);
      throw error;
    }
    return metadata;
  }

  private publish(runId: string, artifact: Artifact) {
    this.db.prepare('INSERT INTO service_artifacts(runId,id,metadata,file,expiresAt) VALUES(?,?,?,?,?)')
      .run(runId, artifact.id, JSON.stringify(artifact), artifact.id, artifact.expiresAt ?? null);
    this.store.event(runId, 'artifact.available', artifact);
  }

  async get(runId: string, artifactId: string) {
    this.store.head(runId);
    const row = this.db.prepare('SELECT metadata,file,expiresAt,purgedAt FROM service_artifacts WHERE runId = ? AND id = ?')
      .get(runId, artifactId) as unknown as ArtifactRow | undefined;
    if (!row) throw new ServiceError(404, 'UNKNOWN_ARTIFACT');
    const artifact = JSON.parse(row.metadata) as Artifact;
    if (!artifactKinds.includes(artifact.kind)) throw new ServiceError(404, 'UNKNOWN_ARTIFACT');
    if (row.purgedAt || (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()))
      throw new ServiceError(410, 'ARTIFACT_EXPIRED');
    const data = await readFile(join(this.artifactDir, row.file)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ServiceError(410, 'ARTIFACT_EXPIRED');
      throw error;
    });
    return { ...artifact, data };
  }

  async removeOrphans() {
    const keep = new Set(this.db.prepare('SELECT file FROM service_artifacts').all().map(({ file }) => String(file)));
    await Promise.allSettled((await readdir(this.artifactDir)).filter(
      (name) => /^[a-f0-9-]{36}(?:\.tmp)?$/.test(name) && !keep.has(name),
    ).map((name) => rm(join(this.artifactDir, name), { force: true })));
  }

  async prune(limits: Retention, protectedRun: (deviceId: string, runId: string) => boolean) {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const cutoff = new Date(now - limits.runRetentionMs).toISOString();
    this.db.prepare(`DELETE FROM service_expired_runs WHERE rowid IN (
      SELECT rowid FROM service_expired_runs WHERE finishedAt < ? ORDER BY finishedAt LIMIT 1000
    )`).run(cutoff);
    this.db.prepare('DELETE FROM service_observations WHERE expires <= ?').run(now);
    this.db.prepare(`
      DELETE FROM service_events WHERE rowid IN (
        SELECT e.rowid FROM service_events e JOIN service_runs r ON r.id=e.runId
        WHERE e.at < ? AND r.status NOT IN ${active} ORDER BY e.at, e.rowid LIMIT 1000
      )
    `).run(new Date(now - limits.eventRetentionMs).toISOString());

    // Advance past protected runs or failed deletes so they cannot starve later pages.
    const old = this.db.prepare(`
      SELECT id,deviceId,finishedAt FROM service_runs WHERE status NOT IN ${active}
        AND finishedAt < ? AND (finishedAt,id) > (?,?)
        AND NOT EXISTS(SELECT 1 FROM service_owned_sessions WHERE runId=service_runs.id)
        ORDER BY finishedAt,id LIMIT 64
    `).all(cutoff, ...this.cursor);
    const last = old.at(-1);
    this.cursor = old.length < 64 ? ['', ''] : [String(last!.finishedAt), String(last!.id)];
    // Keep only the newest runs per device as a ring buffer. Active runs and
    // rows with pending device sessions are skipped and retried later.
    const limit = limits.runHistoryLimit ?? 0;
    const beyond = Number.isSafeInteger(limit) && limit > 0 ? this.db.prepare(`
      SELECT r.id, r.deviceId FROM service_devices d CROSS JOIN service_runs r
      WHERE r.deviceId=d.id AND (r.createdAt,r.id) < (
        SELECT createdAt,id FROM service_runs WHERE deviceId=d.id
        ORDER BY createdAt DESC,id DESC LIMIT 1 OFFSET ?
      ) AND r.status NOT IN ${active}
        AND (r.createdAt, r.id) > (?, ?)
        AND NOT EXISTS(SELECT 1 FROM service_owned_sessions s WHERE s.runId = r.id)
      ORDER BY r.createdAt, r.id LIMIT 64
    `).all(limit - 1, ...this.countCursor) : [];
    const countLast = beyond.at(-1);
    this.countCursor = beyond.length < 64 ? ['', ''] : [String(countLast!.createdAt), String(countLast!.id)];
    // Polling and cancellation start at the original run. Keep both links
    // while an automatic continuation is still active on this device.
    const hasLiveChild = this.db.prepare(`SELECT 1 FROM service_runs parent
      JOIN service_runs child ON child.id=json_extract(parent.result, '$.continuedBy')
      LEFT JOIN service_runs last ON last.id=json_extract(child.result, '$.continuedBy')
      WHERE parent.id=? AND parent.kind='chat'
        AND (child.status IN ${active} OR last.status IN ${active})`);
    const ids = [...new Set([
      ...old.map(r => ({ id: String(r.id), deviceId: String(r.deviceId) })),
      ...beyond.map(r => ({ id: String(r.id), deviceId: String(r.deviceId) })),
    ].filter(r => !protectedRun(r.deviceId, r.id) && !hasLiveChild.get(r.id)).map(r => r.id))];
    if (ids.length) this.tx(() => {
      const expire = this.db.prepare(`UPDATE service_artifacts SET expiresAt=?
        WHERE runId=? AND purgedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?)`);
      for (const id of ids) expire.run(at, id, at);
    });

    // Keep the metadata for HTTP 410. A failed file stays in the queue with
    // a retry time, including if its parent run is due for deletion.
    const due = this.db.prepare(`
      SELECT runId,id,file FROM service_artifacts
      WHERE purgedAt IS NULL AND expiresAt<=? AND (retryAt IS NULL OR retryAt<=?)
      ORDER BY expiresAt LIMIT 64
    `).all(at, at);
    for (const { runId, id, file } of due) {
      try {
        if (!/^[a-f0-9-]{36}$/.test(String(file))) throw Error('INVALID_ARTIFACT_FILE');
        await rm(join(this.artifactDir, String(file)), { force: true });
        this.db.prepare('UPDATE service_artifacts SET purgedAt=?,retryAt=NULL WHERE runId=? AND id=?').run(at, runId, id);
      } catch (error) {
        console.warn('ARTIFACT_PURGE_FAILED', id, (error as NodeJS.ErrnoException).code ?? 'IO_ERROR');
        this.db.prepare('UPDATE service_artifacts SET retryAt=? WHERE runId=? AND id=?')
          .run(new Date(now + 60_000).toISOString(), runId, id);
      }
    }
    if (ids.length) this.tx(() => {
      const pending = this.db.prepare('SELECT 1 FROM service_artifacts WHERE runId=? AND purgedAt IS NULL LIMIT 1');
      // Older databases can still have an extra foreign key into service_runs.
      const legacy = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='service_confirmed_steps'").get();
      const deletes = ['service_events', 'service_artifacts', 'service_idempotency', ...(legacy ? ['service_confirmed_steps'] : [])]
        .map(table => this.db.prepare('DELETE FROM ' + table + ' WHERE runId=?'));
      // A small history ring must not shorten the retry guarantee. Retain
      // only deduplication metadata, never request contents or screenshots.
      const remember = this.db.prepare(`INSERT OR REPLACE INTO service_expired_runs(subject,key,digest,runId,finishedAt)
        SELECT i.subject,i.key,i.digest,i.runId,r.finishedAt FROM service_idempotency i
        JOIN service_runs r ON r.id=i.runId WHERE i.runId=? AND r.finishedAt>=?`);
      for (const id of ids) {
        if (pending.get(id)) continue;
        remember.run(id, cutoff);
        for (const statement of deletes) statement.run(id);
        this.db.prepare('DELETE FROM service_runs WHERE id=?').run(id);
      }
    });
  }
}
