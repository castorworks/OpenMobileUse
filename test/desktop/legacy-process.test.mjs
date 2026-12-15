import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { identifyLegacyDaemon } from '../../desktop/main/service/legacy-process.mjs';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { serviceVersion } from '../../dist/service/version.js';

const supported = ['win32', 'darwin'].includes(process.platform);

async function fixture(t, redirected = true) {
  const directory = await mkdtemp(join(tmpdir(), 'omu 旧版 & 服务 '));
  const entry = join(directory, 'cli.js');
  const log = join(directory, 'desktop-service.log');
  await writeFile(entry, `
    const fs = require('node:fs');
    const instanceId = require('node:crypto').randomUUID();
    const version = process.env.OMU_DESKTOP_MANAGED === '1' ? ${JSON.stringify(serviceVersion)} : {};
    const server = require('node:http').createServer((req, res) => {
      if (req.url === '/healthz') {
        res.setHeader('X-OMU-Instance', instanceId);
        return res.end('{"status":"ok"}');
      }
      if (req.headers.authorization !== 'Bearer saved') res.writeHead(401);
      else if (req.url === '/api/capabilities') return res.end(JSON.stringify({ drivers: [], ...version }));
      else if (req.url.startsWith('/api/devices?')) return res.end('{"items":[]}');
      else res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const url = 'http://127.0.0.1:' + server.address().port;
      fs.writeSync(1, JSON.stringify({ url }) + '\\n');
      fs.writeFileSync(require('node:path').join(__dirname, 'connection.json'),
        JSON.stringify({ url, instanceId }), { mode: 0o600 });
      process.send?.({ url });
    });
    process.once('SIGTERM', () => server.close(() => process.exit(0)));
  `);
  const output = await open(log, 'a', 0o600);
  const fd = redirected ? output.fd : 'ignore';
  const child = spawn(process.execPath, [
    entry, 'serve', '--host', '127.0.0.1', '--port', '0', '--state-dir', directory,
  ], { windowsHide: true, env: { ...process.env, OMU_DESKTOP_MANAGED: '0' }, stdio: ['ignore', fd, fd, 'ipc'] });
  const closed = once(child, 'close');
  t.after(async () => {
    if (!child.signalCode && child.exitCode === null) child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const announcement = Promise.race([
    once(child, 'message'), closed.then(() => { throw Error('Legacy fixture exited before announcing its port'); }),
  ]);
  await output.close();
  const [connection] = await announcement;
  if (!redirected) await writeFile(log, JSON.stringify(connection) + '\n');
  return { child, settings: { directory, connection, entry }, log, closed };
}

test('legacy detection rejects other addresses, stale logs and a different command', { skip: !supported }, async t => {
  const { settings, child, log } = await fixture(t);
  const url = settings.connection.url.replace('127.0.0.1', 'localhost');
  assert.equal(await identifyLegacyDaemon({ ...settings, connection: { url } }), undefined);
  assert.equal(await identifyLegacyDaemon({ ...settings, entry: settings.entry + '.other' }), undefined);
  await writeFile(log, '{"url":"http://127.0.0.1:1"}\n', { flag: 'a' });
  assert.equal(await identifyLegacyDaemon(settings), undefined);
  assert.equal(child.exitCode, null);
});

test('a matching manual launch without workbench log redirection is left alone', { skip: !supported }, async t => {
  const { settings, child } = await fixture(t, false);
  assert.equal(await identifyLegacyDaemon(settings), undefined);
  assert.equal(child.exitCode, null);
});

test('only the verified legacy daemon is stopped and disposal alone leaves it running', { skip: !supported }, async t => {
  const { settings, child, closed, log } = await fixture(t);
  await writeFile(log, '{"method":"GET","operation":"health"}\n'.repeat(2000), { flag: 'a' });
  const pending = await identifyLegacyDaemon(settings);
  assert.equal(pending?.pid, child.pid);
  pending.dispose();
  assert.equal(await pending.stop(), false);
  assert.equal(child.exitCode, null);
  const daemon = await identifyLegacyDaemon(settings);
  assert.equal(daemon?.pid, child.pid);
  assert.equal(await daemon.stop(), true);
  daemon.dispose();
  await closed;
});

test('workbench replaces a pre-versioned process after the queue drains, with a stale connection file',
  { skip: !supported, timeout: 90_000 }, async t => {
    const { settings: { directory, connection, entry }, closed } = await fixture(t);
    const db = new DatabaseSync(join(directory, 'service.sqlite'));
    db.exec(`
      CREATE TABLE service_runs (status TEXT, finishedAt TEXT);
      CREATE TABLE service_owned_sessions (runId TEXT);
      CREATE TABLE api_conversations (active_run TEXT);
      CREATE TABLE api_turns (status TEXT);
      INSERT INTO service_runs VALUES ('queued', NULL);
    `);
    const local = { baseURL: connection.url, token: 'saved', stateDirectory: directory };
    const events = [];
    let replacement, exited;
    const bench = new Workbench(event => events.push(event), {
      preferences: {
        config: () => ({ mode: 'local' }), clientConfig: () => local,
        configureLocal({ baseURL }) { local.baseURL = baseURL; },
      },
      localServiceOptions: {
        stateDir: directory, entry, serviceEnvironment: async () => ({ ...process.env }),
        spawn(...args) {
          replacement = spawn(...args);
          exited = once(replacement, 'close');
          return replacement;
        },
      },
    });
    try {
      await bench.devices();
      assert.equal(bench.config().serviceWarning, 'SERVICE_UPGRADE_PENDING');
      db.exec("UPDATE service_runs SET status='running'");
      await bench.checkLocal();
      assert.equal(replacement, undefined);
      db.exec("UPDATE service_runs SET status='succeeded', finishedAt='2026-01-01'");
      await bench.checkLocal();
      assert.ok(replacement);
      await closed;
      assert.equal(bench.config().serviceWarning, undefined);
      assert.equal(events.at(-1).reconnected, true);
      assert.equal(bench.capabilities.buildId, serviceVersion.buildId);
      await bench.devices();
      assert.equal(db.prepare('SELECT status FROM service_runs').get().status, 'succeeded');
    } finally {
      await bench.shutdown();
      db.close();
      if (replacement) {
        replacement.ref();
        replacement.kill();
        await exited;
      }
    }
  });
