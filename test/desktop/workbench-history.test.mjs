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
