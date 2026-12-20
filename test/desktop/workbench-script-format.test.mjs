import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

test('Desktop has no legacy library or conversion API and rejects a saved script as a draft', async t => {
  const api = new ApiClient({ token: 'token', fetch: async () => assert.fail('unexpected request') });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  for (const name of ['scripts', 'importScript', 'saveRecording', 'continueRecording', 'exportScript', 'scriptInfo'])
    assert.equal(workbench[name], undefined);
  await assert.rejects(workbench.draftSkill({ scriptId: 'saved', title: 'Old' }), /INVALID_SKILL/);
  await assert.rejects(workbench.start('phone', 'script', 'saved'), /INVALID_SKILL/);
  await assert.rejects(workbench.start('phone', 'script', { id: 'saved' }), /INVALID_SKILL/);
});

test('Desktop can diagnose a missing service without a token', async (t) => {
  const api = new ApiClient({ token: '', fetch: async () => { throw Error('offline'); } });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  assert.deepEqual((await workbench.diagnoseService()).map((check) => check.status), [
    'API_UNREACHABLE', 'API_UNREACHABLE', 'API_TOKEN_REQUIRED',
  ]);
});

test('Desktop lists all skill versions and runs the selected version without querying saved scripts', async t => {
  const skill = { id: 'settings.wifi', title: 'Network settings', platforms: ['harmony'] };
  const run = {
    id: 'test-run', deviceId: 'phone', kind: 'script', createdAt: '2026-01-01',
    status: 'succeeded', artifacts: [], result: { rounds: [] },
  };
  const submissions = [];
  const cursors = [];
  const api = new ApiClient({ token: 'token', fetch: async (url, options) => {
    if (url.pathname === '/api/skills') {
      assert.equal(url.searchParams.has('includeArchived'), false);
      assert.equal(url.searchParams.get('limit'), '200');
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      return Response.json(cursor
        ? { items: [{ ...skill, version: 2 }] }
        : { items: [{ ...skill, version: 1 }], nextCursor: 'next+page' });
    }
    if (url.pathname === '/api/runs' && options.method === 'POST') {
      submissions.push(JSON.parse(options.body));
      return Response.json(run);
    }
    if (url.pathname === '/api/runs/test-run/events') return Response.json({ items: [] });
    if (url.pathname === '/api/runs/test-run') return Response.json(run);
    assert.fail('Unexpected HTTP request ' + url.href);
  } });
  const records = [];
  const workbench = new Workbench(event => records.push(event.record), { api });
  t.after(() => workbench.shutdown());
  assert.deepEqual(await workbench.skills(), [
    { ...skill, version: 1 }, { ...skill, version: 2 },
  ]);
  assert.deepEqual(cursors, [null, 'next+page']);
  for (const bad of [{ skillId: skill.id }, { skillVersion: 1 }, { skillId: skill.id, skillVersion: 0 },
    { skillId: skill.id, skillVersion: 2, id: 'saved' }]) {
    await assert.rejects(workbench.start('phone', 'script', bad), /INVALID_SKILL/);
  }
  const pinned = { skillId: skill.id, skillVersion: 2 };
  await workbench.start('phone', 'script', { ...pinned, title: skill.title });
  await workbench.watchers.get(run.id)?.done;
  assert.equal(records.at(-1).title, 'Network settings · settings.wifi v2');
  assert.deepEqual(submissions, [
    { deviceId: 'phone', kind: 'script', input: pinned, preview: true },
  ]);
});

test('An unavailable skill endpoint never falls back to saved scripts', async t => {
  for (const status of [403, 404]) {
    const requests = [];
    const api = new ApiClient({ token: 'token', fetch: async url => {
      requests.push(url.pathname);
      return new Response(null, { status });
    } });
    const workbench = new Workbench(() => {}, { api });
    t.after(() => workbench.shutdown());
    await assert.rejects(workbench.skills(), { status });
    assert.deepEqual(requests, ['/api/skills']);
  }
});
