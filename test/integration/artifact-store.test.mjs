import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RunStore } from '../../dist/storage/run-store.js';
import { ArtifactStore } from '../../dist/storage/artifact-store.js';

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
  for (const id of [first, second]) insert.run(runId, id, JSON.stringify({ id, expiresAt: new Date(0).toISOString() }), id);
  const files = new ArtifactStore(data, runs, dir, 1000);
  const limits = { runRetentionMs: 600000, eventRetentionMs: 600000 };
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
