import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// The pre-versioned API committed the run and its conversation together. Only
// active states keep the legacy process busy; every terminal state released so far
// is allowed to finish the upgrade.
const active = "('queued','starting','running','cancelling')";
const busy = `
  SELECT 1 WHERE
    EXISTS (SELECT 1 FROM service_owned_sessions) OR
    EXISTS (SELECT 1 FROM api_conversations WHERE active_run IS NOT NULL) OR
    EXISTS (SELECT 1 FROM service_runs WHERE finishedAt IS NULL OR status IS NULL OR status IN ${active}) OR
    EXISTS (SELECT 1 FROM api_turns WHERE status IS NULL OR status IN ${active})
`;

function openLegacyDatabase(directory, readOnly) {
  const file = join(directory, 'service.sqlite');
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size || (process.getuid && stat.uid !== process.getuid())) return;
  // Do not create a missing database or run schema migrations.
  const url = pathToFileURL(file);
  url.searchParams.set('mode', readOnly ? 'ro' : 'rw');
  return new DatabaseSync(url.href, { readOnly });
}

// A fast poll while a previously verified daemon is busy. A negative result
// still needs fresh identity checks and the atomic check below.
export function isLegacyBusy(directory) {
  let db;
  try {
    db = openLegacyDatabase(directory, true);
    return !!db?.prepare(busy).get();
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

// Only for a separately identified legacy desktop process. Keep the writer
// lock until it stops so another client cannot enqueue work after the check.
export async function stopLegacyIfIdle({ directory, signal, stop }) {
  signal?.throwIfAborted();
  let db;
  try {
    db = openLegacyDatabase(directory, false);
    if (!db) return 'unverified';
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare(busy).get()) return 'busy';
    signal?.throwIfAborted();
    const stopped = await stop();
    signal?.throwIfAborted();
    return stopped === true ? 'stopped' : 'unverified';
  } catch (error) {
    signal?.throwIfAborted();
    // SQLite BUSY and LOCKED are transient. An unreadable or incompatible
    // database is not evidence that it is safe to stop the process.
    return error?.errcode === 5 || error?.errcode === 6 ? 'busy' : 'unverified';
  } finally {
    db?.close(); // Rolls back BEGIN IMMEDIATE on every exit.
  }
}
