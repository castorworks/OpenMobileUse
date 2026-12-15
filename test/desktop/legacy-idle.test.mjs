import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isLegacyBusy, stopLegacyIfIdle } from '../../desktop/main/service/legacy-idle.mjs';

async function state(t, close) {
  const directory = await mkdtemp(join(tmpdir(), 'omu 旧服务 #%-'));
  t.after(() => {
    close?.();
    return rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function legacy(t) {
  let db;
  const directory = await state(t, () => db?.close());
  db = new DatabaseSync(join(directory, 'service.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE service_runs (status TEXT, finishedAt TEXT);
    CREATE TABLE service_owned_sessions (runId TEXT);
    CREATE TABLE api_conversations (active_run TEXT);
    CREATE TABLE api_turns (conversation_id TEXT, turn INTEGER, run_id TEXT UNIQUE, status TEXT);
  `);
  return { directory, db };
}

test('legacy upgrade waits for every run, device session and conversation to finish', async t => {
  const { directory, db } = await legacy(t);
  let stops = 0;
  const attempt = () => stopLegacyIfIdle({ directory, stop: () => { stops++; return true; } });
  for (const status of ['queued', 'starting', 'running', 'cancelling', 'unknown', null]) {
    db.prepare("INSERT INTO service_runs VALUES (?, '2026-01-01')").run(status);
    assert.equal(isLegacyBusy(directory), true);
    assert.equal(await attempt(), 'busy');
    db.exec('DELETE FROM service_runs');
  }
  db.exec("INSERT INTO service_runs VALUES ('succeeded', NULL)");
  assert.equal(await attempt(), 'busy');
  db.exec(`
    UPDATE service_runs SET finishedAt='2026-01-01';
    INSERT INTO service_runs VALUES ('failed','2026-01-01'),('needs_review','2026-01-01'),('cancelled','2026-01-01');
    INSERT INTO service_owned_sessions VALUES ('lease');
  `);
  assert.equal(await attempt(), 'busy');
  db.exec("DELETE FROM service_owned_sessions; INSERT INTO api_conversations VALUES ('r')");
  assert.equal(await attempt(), 'busy');
  db.exec("UPDATE api_conversations SET active_run=NULL; INSERT INTO api_turns VALUES ('c',1,'r',NULL)");
  assert.equal(await attempt(), 'busy');
  db.exec("UPDATE api_turns SET status='needs_review'");
  assert.equal(isLegacyBusy(directory), false);
  assert.equal(stops, 0);
  assert.equal(await attempt(), 'stopped');
  assert.equal(stops, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM service_runs').get().n, 4);
  assert.deepEqual(db.prepare('PRAGMA table_info(api_turns)').all().map(row => row.name),
    ['conversation_id', 'turn', 'run_id', 'status']);
});

test('legacy upgrade holds the SQLite writer lock until the verified process exits', async t => {
  const { directory, db } = await legacy(t);
  db.exec('BEGIN IMMEDIATE');
  assert.equal(isLegacyBusy(directory), false);
  let stops = 0;
  const attempt = () => stopLegacyIfIdle({
    directory,
    async stop() {
      stops++;
      await Promise.resolve();
      assert.throws(() => db.exec("INSERT INTO service_runs VALUES ('queued',NULL)"), { errcode: 5 });
      return true;
    },
  });
  assert.equal(await attempt(), 'busy');
  db.exec('ROLLBACK');
  assert.deepEqual(await Promise.all([attempt(), attempt()]), ['stopped', 'busy']);
  assert.equal(stops, 1);
  db.exec("INSERT INTO service_runs VALUES ('queued',NULL)");
});

test('legacy upgrade releases the lock on a failed identity recheck or cancellation', async t => {
  const { directory, db } = await legacy(t);
  for (const stop of [() => false, () => {}, async () => { throw Error('not verified'); }]) {
    assert.equal(await stopLegacyIfIdle({ directory, stop }), 'unverified');
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
  }
  const controller = new AbortController();
  let calls = 0;
  const attempt = () => stopLegacyIfIdle({
    directory, signal: controller.signal,
    stop() { calls++; controller.abort(Error('CANCELLED')); },
  });
  await assert.rejects(attempt(), /CANCELLED/);
  await assert.rejects(attempt(), /CANCELLED/);
  assert.equal(calls, 1);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
});

test('legacy upgrade refuses missing, invalid or incomplete databases without creating or migrating them', async t => {
  const directory = await state(t);
  let stops = 0;
  const attempt = () => stopLegacyIfIdle({ directory, stop: () => { stops++; return true; } });
  assert.equal(isLegacyBusy(directory), false);
  assert.equal(await attempt(), 'unverified');
  assert.deepEqual(await readdir(directory), []);
  await writeFile(join(directory, 'service.sqlite'), 'not an SQLite database');
  assert.equal(isLegacyBusy(directory), false);
  assert.equal(await attempt(), 'unverified');
  const other = await legacy(t);
  other.db.exec('DROP TABLE api_turns');
  assert.equal(await stopLegacyIfIdle({ directory: other.directory, stop: () => { stops++; return true; } }), 'unverified');
  assert.equal(stops, 0);
});
