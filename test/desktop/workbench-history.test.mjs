import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

function fixture(t, reply) {
  const paths = [];
  const api = new ApiClient({
    baseURL: 'https://service.example', token: 'token', fetch: async url => {
      paths.push(url.pathname + url.search);
      if (url.pathname === '/api/conversations/chat')
        return Response.json({ id: 'chat', deviceId: 'phone', lastTurn: 100, recordedStepCount: 4 },
          { headers: { ETag: '"revision"' } });
      return reply(url);
    },
  });
  const bench = new Workbench(() => {}, { api });
  t.after(() => bench.shutdown());
  return { bench, paths };
}

test('100 turns need two initial requests, with earlier turns and details loaded separately', async t => {
  const { bench, paths } = fixture(t, url => {
    if (url.pathname === '/api/conversations/chat/turns') {
      const first = !url.searchParams.has('cursor');
      const items = Array.from({ length: 50 }, (_, index) => {
        const turn = (first ? 100 : 50) - index;
        return {
          turn, runId: 'run-' + turn, user: 'Open the app.', assistant: 'Please check the phone.',
          status: 'needs_review', reason: 'NO_PROGRESS', replyRequested: false,
          startedAt: '2026-11-24T11:00:00Z', finishedAt: '2026-11-24T11:00:03Z',
        };
      });
      return Response.json({ items, nextCursor: first ? 'earlier=50' : undefined });
    }
    if (url.pathname === '/api/runs/run-100') return Response.json({
      id: 'run-100', deviceId: 'phone', kind: 'chat', status: 'needs_review', reason: 'NO_PROGRESS',
    });
    if (url.pathname === '/api/runs/run-100/events')
      return Response.json({ items: [{ sequence: 1, type: 'run.progress', data: { name: 'Opening' } }] });
    return Response.json({ code: 'UNKNOWN_RUN' }, { status: 404 });
  });
  const chat = await bench.conversation('phone', 'chat');
  assert.deepEqual(paths, ['/api/conversations/chat', '/api/conversations/chat/turns?limit=50']);
  assert.equal(chat.turns.length, 50);
  assert.equal(chat.turns[0].turn, 51);
  assert.equal(chat.turns.at(-1).turn, 100);
  assert.equal(chat.turns[0].started, '2026-11-24T11:00:00Z');
  assert.equal(chat.turns[0].ended, '2026-11-24T11:00:03Z');
  assert.equal(chat.revision, '"revision"');
  assert.equal(chat.recordingId, chat.id);
  const page = await bench.conversation('phone', chat.id, chat.nextCursor);
  assert.equal(paths[3], '/api/conversations/chat/turns?limit=50&cursor=earlier%3D50');
  assert.equal(page.turns[0].turn, 1);
  assert.equal(page.turns.at(-1).turn, 50);
  assert.equal(page.nextCursor, undefined);
  const details = await bench.runDetails('phone', 'run-100');
  assert.equal(details.events[0].name, 'Opening');
  const expired = await bench.runDetails('phone', 'run-1');
  assert.equal(expired.historyError, 'RUN_DETAILS_EXPIRED');
  assert.equal(page.turns[0].status, 'needs_review');
  assert.equal(page.turns[0].reason, 'NO_PROGRESS');
});

test('Legacy replies do not imply success when the service has no turn endpoint', async t => {
  const { bench, paths } = fixture(t, url => {
    if (url.pathname.endsWith('/turns')) return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
    return Response.json({ items: [
      { turn: 1, runId: 'old', role: 'user', content: 'Open the app.' },
      { turn: 1, runId: 'old', role: 'assistant', content: 'Paused.', replyRequested: false },
      { turn: 2, runId: 'old-2', role: 'user', content: 'Try again.' },
      { turn: 2, runId: 'old-2', role: 'assistant', content: 'Which app?', replyRequested: true },
    ] });
  });
  const { turns } = await bench.conversation('phone', 'chat');
  assert.equal(paths.length, 3);
  assert.equal(turns[0].status, 'unknown');
  assert.equal(turns[1].status, 'needs_review');
});

test('Conversations page through the library and rename or delete with a fresh revision', async t => {
  const calls = [];
  const summary = (id, title, extra = {}) => ({
    id, deviceId: 'phone', title, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
    lastTurn: 1, messageCount: 2, recordedStepCount: 3, ...extra,
  });
  const api = new ApiClient({
    baseURL: 'https://service.example', token: 'token', fetch: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : undefined;
      calls.push({ method: options.method ?? 'GET', path: url.pathname + url.search,
        headers: options.headers, body });
      if (url.pathname === '/api/conversations' && !url.searchParams.has('cursor'))
        return Response.json({ items: [summary('first', 'First')], nextCursor: 'page-2' });
      if (url.pathname === '/api/conversations' && url.searchParams.get('cursor') === 'page-2')
        return Response.json({ items: [summary('second', 'Second')], nextCursor: undefined });
      if (url.pathname === '/api/conversations/first' && (options.method ?? 'GET') === 'GET')
        return Response.json({ id: 'first', deviceId: 'phone' }, { headers: { ETag: '"first-1"' } });
      if (url.pathname === '/api/conversations/first' && options.method === 'PATCH')
        return Response.json(summary('first', body.title), { headers: { ETag: '"first-2"' } });
      if (url.pathname === '/api/conversations/first' && options.method === 'DELETE')
        return new Response(null, { status: 204 });
      return Response.json({ code: 'UNKNOWN_CONVERSATION' }, { status: 404 });
    },
  });
  const bench = new Workbench(() => {}, { api });
  t.after(() => bench.shutdown());

  const first = await bench.library('phone');
  assert.equal(first.items[0].updated, '2026-01-02T00:00:00Z');
  assert.equal(first.items[0].stepCount, 3);
  assert.equal(first.nextCursor, 'page-2');
  const second = await bench.library('phone', 'page-2');
  assert.equal(second.items[0].id, 'second');
  assert.equal(second.nextCursor, undefined);

  await assert.rejects(bench.renameConversation('phone', 'first', '   '), /INVALID_TITLE/);
  await assert.rejects(bench.renameConversation('phone', 'first', 'x'.repeat(101)), /INVALID_TITLE/);
  await assert.rejects(bench.renameConversation('phone', 'first', 42), /INVALID_TITLE/);
  assert.equal(calls.length, 2);

  const renamed = await bench.renameConversation('phone', 'first', '  Renamed  ');
  assert.equal(renamed.title, 'Renamed');
  assert.equal(renamed.stepCount, 3);
  assert.equal(renamed.revision, '"first-2"');
  const patch = calls.at(-1);
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.headers.get('If-Match'), '"first-1"');
  assert.deepEqual(patch.body, { title: 'Renamed' });

  const deleted = await bench.deleteConversation('phone', 'first');
  assert.deepEqual(deleted, { id: 'first' });
  const remove = calls.at(-1);
  assert.equal(remove.method, 'DELETE');
  assert.equal(remove.headers.get('If-Match'), '"first-1"');

  const foreign = new ApiClient({
    baseURL: 'https://service.example', token: 'token',
    fetch: async () => Response.json({ id: 'first', deviceId: 'other' }, { headers: { ETag: '"other-1"' } }),
  });
  const other = new Workbench(() => {}, { api: foreign });
  t.after(() => other.shutdown());
  await assert.rejects(other.renameConversation('phone', 'first', 'Renamed'), /UNKNOWN_CONVERSATION/);
  await assert.rejects(other.deleteConversation('phone', 'first'), /UNKNOWN_CONVERSATION/);
});

test('History uses bounded run summaries and requests no run payloads until a row opens', async t => {
  const { bench, paths } = fixture(t, url => {
    const current = url.searchParams.get('activeOnly') === 'true';
    const items = current ? [] : Array.from({ length: 31 }, (_, index) => ({
      id: 'run-' + index, deviceId: 'phone', kind: 'script', status: 'succeeded', title: 'script',
    }));
    return Response.json({ items, nextCursor: current ? undefined : 'next' });
  });
  const result = await bench.history('phone', true);
  assert.equal(result.history.length, 30);
  assert.equal(result.history[0].summaryOnly, true);
  assert.deepEqual(paths, [
    '/api/runs?deviceId=phone&view=workbench&activeOnly=true&limit=200',
    '/api/runs?deviceId=phone&view=scripts&limit=31',
  ]);
});
