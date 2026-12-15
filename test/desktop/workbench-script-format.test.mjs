import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

const script = {
  platform: 'android',
  steps: [{ action: 'launchApp', app: 'settings' }, { action: 'check', inApp: 'com.android.settings' }],
};

test('Desktop submits unified HTTP scripts and uses service ETags to archive and restore', async (t) => {
  let archived = false;
  let writes = 0;
  const api = new ApiClient({ token: 'token', fetch: async (url, options) => {
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    if (url.pathname === '/api/scripts' && options.method === 'POST') {
      assert.deepEqual(body, { title: '设置', source: 'document', script });
      return Response.json({ id: 'saved' }, { status: 201 });
    }
    if (url.pathname === '/api/scripts/saved/content') return Response.json(script);
    if (url.pathname === '/api/scripts/saved' && options.method === 'GET') return Response.json({ title: '设置', archived }, { headers: { ETag: '"v' + writes + '"' } });
    if (url.pathname === '/api/scripts/saved' && options.method === 'PATCH') {
      assert.equal(options.headers.get('If-Match'), '"v' + writes++ + '"');
      archived = body.archived;
      return Response.json({ archived });
    }
    assert.fail('Unexpected HTTP request ' + url.href);
  } });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  const id = await workbench.importScript('设置', JSON.stringify(script));
  assert.equal(id, 'saved');
  assert.deepEqual(await workbench.exportScript(id), { title: '设置', script });
  assert.deepEqual(await workbench.removeScript(id), { archived: true });
  assert.deepEqual(await workbench.restoreRecording(id), { archived: false });
  assert.equal(writes, 2);
});

test('Desktop can diagnose a missing service without a token', async (t) => {
  const api = new ApiClient({ token: '', fetch: async () => { throw Error('offline'); } });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  assert.deepEqual((await workbench.diagnoseService()).map((check) => check.status), [
    'API_UNREACHABLE', 'API_UNREACHABLE', 'API_TOKEN_REQUIRED',
  ]);
});

test('Desktop lists all skill versions and runs the selected version without changing script requests', async t => {
  const skill = { id: 'settings.wifi', title: 'Network settings', platforms: ['harmony'] };
  const saved = { id: 'saved', title: 'Recording', source: 'user', platforms: ['android'], stepCount: 2 };
  const run = {
    id: 'test-run', deviceId: 'phone', kind: 'script', createdAt: '2026-01-01',
    status: 'succeeded', artifacts: [], result: { rounds: [] },
  };
  const submissions = [];
  const cursors = [];
  const api = new ApiClient({ token: 'token', fetch: async (url, options) => {
    if (url.pathname === '/api/scripts') return Response.json({ items: [saved] });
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
  assert.deepEqual(await workbench.scripts(), [saved]);
  assert.deepEqual(cursors, []);
  assert.deepEqual(await workbench.scripts(true, true), [
    saved, { ...skill, source: 'skill', version: 1 }, { ...skill, source: 'skill', version: 2 },
  ]);
  assert.deepEqual(cursors, [null, 'next+page']);
  for (const bad of [{ skillId: skill.id }, { skillVersion: 1 }, { skillId: skill.id, skillVersion: 0 },
    { skillId: skill.id, skillVersion: 2, id: saved.id }]) {
    await assert.rejects(workbench.start('phone', 'script', bad), /INVALID_SKILL/);
  }
  const pinned = { skillId: skill.id, skillVersion: 2 };
  await workbench.start('phone', 'script', { ...pinned, title: skill.title });
  await workbench.watchers.get(run.id)?.done;
  assert.equal(records.at(-1).title, 'Network settings · settings.wifi v2');
  await workbench.start('phone', 'script', { id: saved.id, title: saved.title });
  await workbench.watchers.get(run.id)?.done;
  assert.deepEqual(submissions, [
    { deviceId: 'phone', kind: 'script', input: pinned, preview: true },
    { deviceId: 'phone', kind: 'script', input: { scriptId: saved.id }, preview: true },
  ]);
});

test('Missing or restricted skill endpoints do not hide the existing script library', async t => {
  const saved = { id: 'recording' };
  for (const status of [403, 404]) {
    const api = new ApiClient({ token: 'token', fetch: async url => url.pathname === '/api/scripts'
      ? Response.json({ items: [saved] }) : new Response(null, { status }) });
    const workbench = new Workbench(() => {}, { api });
    t.after(() => workbench.shutdown());
    assert.deepEqual(await workbench.scripts(false, true), [saved]);
  }
});
