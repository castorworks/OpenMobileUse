import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RunStore } from '../../dist/storage/run-store.js';
import { ArtifactStore } from '../../dist/storage/artifact-store.js';
import { ApiData } from '../../dist/storage/api-data.js';

test('retention migrates old files, isolates deletion failures and never reaps a purged file twice', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-retention-'));
  const db = new DatabaseSync(':memory:');
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const data = { db, transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
  db.exec(`CREATE TABLE service_artifacts (
    runId TEXT NOT NULL, id TEXT NOT NULL, metadata TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(runId,id)
  )`);
  const runs = new RunStore(data);
  const runId = randomUUID(), first = randomUUID(), second = randomUUID();
  db.exec("INSERT INTO service_devices(id, platform) VALUES ('phone','harmony')");
  db.prepare(`INSERT INTO service_runs(id,deviceId,status,kind,owner,principal,request,job,createdAt,finishedAt)
    VALUES (?,'phone','succeeded','capture','user','{}','{}','{}',?,?)`)
    .run(runId, new Date().toISOString(), new Date().toISOString());
  const insert = db.prepare('INSERT INTO service_artifacts(runId,id,metadata,file) VALUES (?,?,?,?)');
  for (const id of [first, second]) insert.run(runId, id, JSON.stringify({ id, kind: 'screenshot', expiresAt: new Date(0).toISOString() }), id);
  const hidden = randomUUID();
  insert.run(runId, hidden, JSON.stringify({ id: hidden, kind: 'recording' }), hidden);
  const files = new ArtifactStore(data, runs, dir, 1000);
  await assert.rejects(files.get(runId, hidden), { status: 404, code: 'UNKNOWN_ARTIFACT' });
  assert.deepEqual(runs.getRun(runId).artifacts.map(item => item.id), [first, second]);
  db.prepare('DELETE FROM service_artifacts WHERE id=?').run(hidden);
  const limits = { runRetentionMs: 600000, eventRetentionMs: 600000, runHistoryLimit: 256 };
  const prune = () => files.prune(limits, () => false);
  const row = id => db.prepare('SELECT * FROM service_artifacts WHERE id=?').get(id);
  await mkdir(join(dir, first)); // A directory cannot be removed with the file-only operation.
  await writeFile(join(dir, second), 'expired');
  const warnings = t.mock.method(console, 'warn', () => {});
  await prune();
  assert.equal(warnings.mock.callCount(), 1);
  assert.ok(row(first).retryAt);
  assert.ok(row(second).purgedAt);
  await assert.rejects(readFile(join(dir, second)), { code: 'ENOENT' });
  await assert.rejects(files.get(runId, second), { status: 410, code: 'ARTIFACT_EXPIRED' });
  await writeFile(join(dir, second), 'replacement');
  await prune();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(await readFile(join(dir, second), 'utf8'), 'replacement');
  await rm(join(dir, first), { recursive: true });
  db.prepare('UPDATE service_artifacts SET retryAt=NULL WHERE id=?').run(first);
  db.prepare('UPDATE service_runs SET finishedAt=? WHERE id=?').run(new Date(0).toISOString(), runId);
  await files.prune(limits, () => true);
  assert.ok(row(first).purgedAt);
  assert.equal(runs.head(runId).status, 'succeeded');
  await prune();
  assert.throws(() => runs.head(runId), { code: 'UNKNOWN_RUN' });
});

test('each device retains only its newest runs while conversations keep turn snapshots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-run-ring-'));
  const api = new ApiData(dir);
  t.after(async () => { api.close(); await rm(dir, { recursive: true, force: true }); });
  const data = { db: api.db, transaction: work => api.transaction(work) };
  const runs = new RunStore(data);
  const files = new ArtifactStore(data, runs, api.artifactDir, 1000);
  await files.initialize();
  api.db.exec("INSERT INTO service_devices(id,platform) VALUES ('phone-a','harmony'),('phone-b','harmony')");
  const owner = { subject: 'local-admin', permissions: ['*'], devices: ['*'] };
  const insert = api.db.prepare(`INSERT INTO service_runs
    (id,deviceId,status,kind,owner,principal,request,job,createdAt,finishedAt)
    VALUES (?,?,?,'chat','local-admin','{}','{}','{}',?,?)`);
  const stamp = (offset) => new Date(Date.parse('2026-01-01T00:00:00Z') + offset * 1000).toISOString();
  const addRun = (id, deviceId, offset, status = 'succeeded') =>
    insert.run(id, deviceId, status, stamp(offset), status === 'succeeded' ? stamp(offset) : null);

  // An old active run is outside the ring but must never be deleted.
  const active = randomUUID();
  addRun(active, 'phone-a', -1, 'running');
  const evicted = randomUUID();
  const protectedRunId = randomUUID();
  for (let index = 0; index < 270; index++) {
    const id = index === 0 ? evicted : index === 1 ? protectedRunId : randomUUID();
    addRun(id, 'phone-a', index);
  }
  // A second device keeps its own ring and is unaffected by phone-a.
  for (let index = 0; index < 3; index++) addRun(randomUUID(), 'phone-b', index);

  const device = { id: 'phone-a', platform: 'harmony' };
  const started = api.beginConversation(owner, { kind: 'chat', input: { message: 'Open settings' } }, device, evicted);
  api.completeConversation({ ...started, runId: evicted, status: 'succeeded', answer: 'Done' });

  const artifactId = randomUUID();
  await writeFile(join(api.artifactDir, artifactId), 'report');
  api.db.prepare(`INSERT INTO service_events(runId,sequence,type,at,data) VALUES (?,1,'run.status',?,'{}')`)
    .run(evicted, stamp(0));
  // Upgraded databases may still have this foreign key. Retention must continue working.
  api.db.exec('CREATE TABLE service_confirmed_steps (runId TEXT REFERENCES service_runs(id), sequence INTEGER, body TEXT)');
  api.db.prepare('INSERT INTO service_confirmed_steps(runId,sequence,body) VALUES (?,1,?)').run(evicted, '{}');
  api.db.prepare(`INSERT INTO service_artifacts(runId,id,metadata,file,expiresAt) VALUES (?,?,?,?,NULL)`)
    .run(evicted, artifactId, JSON.stringify({ id: artifactId, kind: 'report', mediaType: 'application/json' }), artifactId);
  api.db.prepare(`INSERT INTO service_idempotency(subject,key,digest,runId) VALUES ('local-admin','key','digest',?)`)
    .run(evicted);

  const limits = { runRetentionMs: 3650 * 86400000, eventRetentionMs: 3650 * 86400000, runHistoryLimit: 256 };
  await files.prune(limits, (_deviceId, id) => id === protectedRunId);

  assert.throws(() => runs.head(evicted), { code: 'UNKNOWN_RUN' });
  assert.equal(runs.head(active).status, 'running');
  assert.equal(runs.head(protectedRunId).status, 'succeeded');
  const count = (deviceId) => api.db.prepare('SELECT COUNT(*) AS n FROM service_runs WHERE deviceId=?').get(deviceId).n;
  assert.equal(count('phone-a'), 258); // 256 newest + protected + active
  assert.equal(count('phone-b'), 3);
  const forRun = (table) => api.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE runId=?`).get(evicted).n;
  for (const table of ['service_events', 'service_confirmed_steps', 'service_artifacts', 'service_idempotency'])
    assert.equal(forRun(table), 0, table);
  await assert.rejects(readFile(join(api.artifactDir, artifactId)), { code: 'ENOENT' });

  // The conversation turn survives its run and keeps its durable outcome.
  const [turn] = api.listTurns(owner, started.id, Number.MAX_SAFE_INTEGER, 10);
  assert.equal(turn.runId, evicted);
  assert.equal(turn.status, 'succeeded');
  assert.equal(turn.assistant, 'Done');

  // Without protection the remaining beyond-cap row is evicted on the next pass.
  await files.prune(limits, () => false);
  assert.throws(() => runs.head(protectedRunId), { code: 'UNKNOWN_RUN' });
  assert.equal(count('phone-a'), 257);
});
