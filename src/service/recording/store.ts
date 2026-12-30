import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { clock, ServiceError } from '../../storage/run-store.js';
import type { RecordingOptions, RecordingPart, ScreenRecording } from './types.js';

type Row = { metadata: string; owner: string };
const parse = (row: Row) => JSON.parse(row.metadata) as ScreenRecording;

// Keep the idempotency receipt after the much larger media file expires.
// Files are addressed by server-generated UUIDs only.
export class RecordingStore {
  constructor(private readonly db: DatabaseSync, private readonly directory: string,
    private readonly retentionMs: number, private readonly historyMs: number) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS service_recordings(
        id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, owner TEXT NOT NULL, requestKey TEXT NOT NULL,
        metadata TEXT NOT NULL, endedAt TEXT, expiresAt TEXT, purged INTEGER NOT NULL DEFAULT 0,
        UNIQUE(owner, requestKey)
      );
      CREATE INDEX IF NOT EXISTS service_recordings_device ON service_recordings(deviceId,owner);
      CREATE INDEX IF NOT EXISTS service_recordings_expiry ON service_recordings(expiresAt) WHERE purged=0;
    `);
  }

  private file(id: string, part?: number) {
    return join(this.directory, id + (part === undefined ? '' : '.' + part) + '.mp4');
  }
  temporary(id: string, part?: number) { return this.file(id, part) + '.tmp'; }

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const row of this.db.prepare('SELECT metadata,owner FROM service_recordings WHERE endedAt IS NULL').all()) {
      this.fail(parse(row as Row), 'RECORDING_INTERRUPTED');
    }
    const published = this.db.prepare('SELECT metadata,owner FROM service_recordings WHERE id=? AND expiresAt IS NOT NULL AND purged=0');
    for (const name of await readdir(this.directory)) {
      const match = /^([a-f0-9-]{36})(?:\.(\d+))?\.mp4(\.tmp(?:\.crop)?)?$/.exec(name);
      if (!match) continue;
      const row = published.get(match[1]) as Row | undefined;
      const parts = row && parse(row).parts;
      if (match[3] || !row || (match[2] ? !parts?.[Number(match[2]) - 1] : !!parts))
        await rm(join(this.directory, name), { force: true }).catch(() => console.warn('RECORDING_CLEANUP_FAILED'));
    }
    await this.prune();
  }

  prior(owner: string, key: string, deviceId: string, options: RecordingOptions) {
    const row = this.db.prepare('SELECT metadata,owner FROM service_recordings WHERE owner=? AND requestKey=?')
      .get(owner, key) as Row | undefined;
    if (!row) return;
    const value = parse(row);
    const saved = { ...value, mode: value.mode ?? 'timed' };
    if (value.deviceId !== deviceId || Object.entries(options).some(([key, item]) =>
      (key === 'audio' && value.audioFallback ? true : saved[key as keyof RecordingOptions]) !== item))
      throw new ServiceError(409, 'IDEMPOTENCY_CONFLICT');
    if (value.expiresAt && value.expiresAt <= clock()) throw new ServiceError(410, 'RECORDING_EXPIRED');
    return value;
  }

  create(deviceId: string, owner: string, key: string, options: RecordingOptions & { durationSeconds: number }): ScreenRecording {
    const value: ScreenRecording = {
      ...options, id: randomUUID(), deviceId, status: 'starting', audio: options.audio ?? true, createdAt: clock(),
      ...(options.mode === 'video' || options.segmentSeconds ? { parts: [] } : {}),
      ...(options.mode === 'video' ? { completedVideos: 0 } : {}),
      ...(options.mode === 'live' ? { reconnects: 0 } : {}),
    };
    this.db.prepare('INSERT INTO service_recordings(id,deviceId,owner,requestKey,metadata) VALUES(?,?,?,?,?)')
      .run(value.id, deviceId, owner, key, JSON.stringify(value));
    return value;
  }

  get(id: string, owner?: string) {
    const row = this.db.prepare('SELECT metadata,owner FROM service_recordings WHERE id=?').get(id) as Row | undefined;
    if (!row || (owner !== undefined && row.owner !== owner)) throw new ServiceError(404, 'RECORDING_NOT_FOUND');
    const value = parse(row);
    if (value.expiresAt && value.expiresAt <= clock()) throw new ServiceError(410, 'RECORDING_EXPIRED');
    return value;
  }

  list(deviceId: string, owner?: string) {
    return this.db.prepare(`SELECT metadata,owner FROM service_recordings
      WHERE deviceId=? AND (? IS NULL OR owner=?) AND (expiresAt IS NULL OR expiresAt>?)
      ORDER BY rowid DESC LIMIT 100`).all(deviceId, owner ?? null, owner ?? null, clock()).map(row => parse(row as Row));
  }

  save(value: ScreenRecording) {
    this.db.prepare('UPDATE service_recordings SET metadata=?,endedAt=?,expiresAt=? WHERE id=?')
      .run(JSON.stringify(value), value.endedAt ?? null, value.expiresAt ?? null, value.id);
  }

  fail(value: ScreenRecording, reason: string) {
    this.save({ ...value, status: 'failed', reason, endedAt: clock(),
      ...(value.parts?.length && { expiresAt: this.expires() }) });
  }

  private expires() { return new Date(Date.now() + this.retentionMs).toISOString(); }

  async publish(value: ScreenRecording, durationMs: number, check: () => void, crop?: RecordingPart['crop']) {
    const index = value.parts && value.parts.length + 1;
    if (index && index > 2000) throw Error('RECORDING_PART_LIMIT');
    const source = this.temporary(value.id, index) + (crop ? '.crop' : '');
    const { size } = await stat(source);
    if (!size || !Number.isSafeInteger(durationMs) || durationMs <= 0) throw Error('RECORDING_WRITE_FAILED');
    await rename(source, this.file(value.id, index));
    check();
    if (value.parts && index) {
      const downloadUrl = '/api/recordings/' + value.id + '/file?part=' + index;
      const next = { ...value, parts: [...value.parts, { index, durationMs, sizeBytes: size, downloadUrl, crop }],
        sizeBytes: (value.sizeBytes ?? 0) + size, durationMs: (value.durationMs ?? 0) + durationMs };
      this.save(next);
      Object.assign(value, next);
      return;
    }
    this.save({ ...value, status: 'completed', endedAt: clock(), durationMs, sizeBytes: size,
      expiresAt: this.expires(),
      downloadUrl: '/api/recordings/' + value.id + '/file' });
  }

  complete(value: ScreenRecording) {
    if (!value.parts?.length) throw Error('RECORDING_NOT_READY');
    this.save({ ...value, status: 'completed', endedAt: clock(), expiresAt: this.expires(),
      ...(value.parts.length === 1 && { downloadUrl: value.parts[0].downloadUrl }) });
  }

  async discard(value: ScreenRecording) {
    const index = value.parts && value.parts.length + 1;
    await Promise.allSettled([this.file(value.id, index), this.temporary(value.id, index), this.temporary(value.id, index) + '.crop']
      .map(file => rm(file, { force: true })));
  }

  async download(value: ScreenRecording, index?: number) {
    if (value.expiresAt && value.expiresAt <= clock()) throw new ServiceError(410, 'RECORDING_EXPIRED');
    if (index === undefined && value.status !== 'completed') throw new ServiceError(409, 'RECORDING_NOT_READY');
    if (index === undefined && value.parts) {
      if (value.parts.length !== 1) throw new ServiceError(409, 'RECORDING_PART_REQUIRED');
      index = 1;
    }
    const sizeBytes = index === undefined ? value.sizeBytes : value.parts?.[index - 1]?.sizeBytes;
    if (!sizeBytes) throw new ServiceError(404, 'RECORDING_PART_NOT_FOUND');
    const file = await open(this.file(value.id, index), 'r').catch(error => {
      if (error.code === 'ENOENT') throw new ServiceError(410, 'RECORDING_EXPIRED');
      throw error;
    });
    try {
      if ((await file.stat()).size !== sizeBytes) throw new ServiceError(410, 'RECORDING_INCOMPLETE');
      return { file, sizeBytes, index };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async prune() {
    const due = this.db.prepare(`SELECT id,metadata,owner FROM service_recordings WHERE purged=0 AND expiresAt<=?
      ORDER BY expiresAt LIMIT 64`).all(clock());
    for (const row of due) {
      const { id, parts } = parse(row as Row);
      try {
        if (parts) for (const part of parts) await rm(this.file(id, part.index), { force: true });
        else await rm(this.file(id), { force: true });
      }
      catch { continue; }
      this.db.prepare('UPDATE service_recordings SET purged=1 WHERE id=?').run(id);
    }
    this.db.prepare(`DELETE FROM service_recordings WHERE endedAt<? AND (purged=1 OR expiresAt IS NULL)`)
      .run(new Date(Date.now() - this.historyMs).toISOString());
  }
}
