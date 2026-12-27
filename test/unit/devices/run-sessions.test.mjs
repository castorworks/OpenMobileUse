import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { RunSessions } from '../../../dist/service/runs/sessions.js';

const descriptor = sessionId => ({ endpoint: 'http://127.0.0.1:4723', sessionId, ports: [8200] });
const failClose = async () => { throw Error('APPIUM_TIMEOUT'); };

function fixture(t, recover, transport) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE service_owned_sessions (runId TEXT PRIMARY KEY, deviceId TEXT, descriptor TEXT);
    CREATE TABLE service_acknowledgements (id TEXT, deviceId TEXT)`);
  const cleanupFailed = new Set();
  const sessions = new RunSessions(db, { cleanupFailed, transport }, { recover }, 10_000, () => undefined);
  const owners = () => db.prepare('SELECT descriptor FROM service_owned_sessions ORDER BY runId').all()
    .map(row => JSON.parse(row.descriptor).sessionId);
  return { sessions, cleanupFailed, owners, db };
}

test('only a confirmed offline route selects a shorter session close', async t => {
  const closed = [];
  const { sessions } = fixture(t, undefined, id => {
    if (id === 'missing') throw Error('DEVICE_NOT_FOUND');
    return { available: id === 'online' };
  });
  for (const deviceId of ['online', 'offline', 'missing'])
    await sessions.closeDriverSession('run', deviceId, { async close(disconnected) { closed.push(disconnected); } });
  assert.deepEqual(closed, [false, true, false]);
});

test('cleanup retries back off, share a single attempt with diagnosis, and drain on shutdown', async t => {
  let now = 0, shutdown = false;
  t.mock.method(performance, 'now', () => now);
  const calls = [], gate = Promise.withResolvers();
  const { sessions, cleanupFailed, owners } = fixture(t, async owned => {
    calls.push(owned.sessionId);
    if (calls.length < 3) throw Error('APPIUM_DISCONNECTED');
    await gate.promise;
  });
  const owned = descriptor('old');
  sessions.rememberDriverSession('first', 'phone', owned);
  sessions.rememberDriverSession('other', 'tablet', descriptor('active'));
  await assert.rejects(sessions.closeDriverSession('first', 'phone', { owned, close: failClose }),
    /DEVICE_SESSION_CLOSE_FAILED/);
  now = 999;
  sessions.retryFailed();
  assert.deepEqual(calls, ['old']);
  now = 1000;
  sessions.retryFailed();
  await nextTurn();
  now = 2999;
  sessions.retryFailed();
  assert.deepEqual(calls, ['old', 'old']);
  now = 3000;
  sessions.retryFailed();
  sessions.retryFailed();
  const diagnosis = sessions.recoverDevice('phone');
  const close = sessions.closeIdle().then(() => { shutdown = true; });
  await nextTurn();
  assert.deepEqual(calls, ['old', 'old', 'old']);
  assert.equal(shutdown, false);
  assert.deepEqual(owners(), ['old', 'active']);
  assert.ok(cleanupFailed.has('phone'));
  gate.resolve();
  await Promise.all([diagnosis, close]);
  assert.deepEqual(owners(), ['active']);
  assert.equal(cleanupFailed.size, 0);
});

test('startup recovery only retries unresolved descriptors and clears a phone after its last confirmation', async t => {
  let available = false;
  const calls = [];
  const { sessions, cleanupFailed, owners } = fixture(t, async owned => {
    calls.push(owned.sessionId);
    if (owned.sessionId === 'slow' && !available) throw Error('APPIUM_UNREACHABLE');
  });
  sessions.rememberDriverSession('a', 'phone', descriptor('slow'));
  sessions.rememberDriverSession('b', 'phone', descriptor('closed'));
  await sessions.recover();
  assert.ok(cleanupFailed.has('phone'));
  assert.deepEqual(owners(), ['slow']);
  available = true;
  await sessions.recoverDevice('phone');
  assert.deepEqual(calls.sort(), ['closed', 'slow', 'slow']);
  assert.equal(cleanupFailed.size, 0);
  assert.deepEqual(owners(), []);
});

test('a missing descriptor or replaced owner is never assumed to have closed', async t => {
  let calls = 0;
  const { sessions, cleanupFailed, owners, db } = fixture(t, async () => { calls++; });
  await assert.rejects(sessions.closeDriverSession('a', 'phone', { close: failClose }), /DEVICE_SESSION_CLOSE_FAILED/);
  await assert.rejects(sessions.recoverDevice('phone'), /DEVICE_SESSION_CLOSE_FAILED/);
  const owned = descriptor('old');
  sessions.rememberDriverSession('b', 'tablet', owned);
  db.prepare('UPDATE service_owned_sessions SET descriptor=? WHERE runId=?').run(JSON.stringify(descriptor('new')), 'b');
  await assert.rejects(sessions.closeDriverSession('b', 'tablet', { owned, close: failClose }),
    /DEVICE_SESSION_CLOSE_FAILED/);
  assert.deepEqual(owners(), ['new']);
  assert.equal(calls, 0);
  assert.deepEqual([...cleanupFailed], ['phone', 'tablet']);
});
