import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runConversation } from '../../dist/ai/conversation/conversation.js';
import { ApiData } from '../../dist/storage/api-data.js';

const phone = { id: randomUUID(), platform: 'android' };
const owner = { subject: 'alice', devices: [phone.id], permissions: ['conversations:read', 'conversations:write'] };
const other = { ...owner, subject: 'bob' };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-checkpoint-storage-'));
  let data = new ApiData(directory);
  t.after(async () => {
    data.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    restart() { data.close(); data = new ApiData(directory); },
    begin(message, id, grant = owner) {
      const runId = randomUUID();
      const input = id ? { conversationId: id, conversationETag: data.getConversation(grant, id).etag } : {};
      if (message !== undefined) input.message = message;
      const request = { kind: message === undefined ? 'step' : 'chat', input };
      return { ...data.beginConversation(grant, request, phone, runId), runId };
    },
    save: ({ id, runId }, state) => data.checkpoint(id, runId, state),
    complete: (run, status, reason) => data.completeConversation({ ...run, status, reason }),
    previous: ({ id, turn }, grant = owner) => data.previousCheckpoint(grant, id, turn),
    remove: id => data.deleteConversation(owner, id, data.getConversation(owner, id).etag),
    count: id => data.db.prepare('SELECT COUNT(*) AS n FROM api_checkpoints WHERE conversation_id=?').get(id).n,
  };
}

test('the last snapshot survives a restart and manual actions, then a successful continuation clears it', async t => {
  const store = await fixture(t);
  const request = '检查蓝牙状态并返回设置';
  const first = store.begin(request);
  const state = {
    request, goals: { completed: ['蓝牙'], remaining: ['设置'], readings: [false, null] },
    notes: ['蓝牙已关闭'], attempted: ['omu.bluetooth'], lastAction: 'back', review: false,
  };
  store.save(first, { request });
  store.save(first, state);
  assert.equal(store.count(first.id), 1);
  store.complete(first, 'needs_review', 'NO_PROGRESS');
  store.restart();
  const manual = store.begin(undefined, first.id);
  store.complete(manual, 'succeeded');
  const resume = store.begin('继续', first.id);
  assert.deepEqual(store.previous(resume), state);
  store.save(resume, { request, notes: ['checked again'] });
  store.complete(resume, 'succeeded');
  store.restart();
  assert.equal(store.count(first.id), 0);
  assert.equal(store.previous(store.begin('继续', first.id)), undefined);
});

test('only the active run can replace a checkpoint, and stale completion cannot clear a newer one', async t => {
  const store = await fixture(t);
  const first = store.begin('initial');
  const second = store.begin('other conversation');
  const busy = { status: 409, code: 'CONVERSATION_BUSY' };
  assert.throws(() => store.save({ ...first, runId: second.runId }, { request: 'foreign' }), busy);
  store.save(first, { request: 'initial' });
  store.complete(first, 'cancelled', 'CANCELLED');
  assert.throws(() => store.save(first, { request: 'late' }), busy);
  const next = store.begin('continue', first.id);
  assert.deepEqual(store.previous(next), { request: 'initial' });
  const updated = { request: 'initial', notes: ['second observation'] };
  store.save(next, updated);
  assert.throws(() => store.save(first, { request: 'stale' }), busy);
  store.complete(first, 'succeeded');
  store.complete(next, 'failed', 'RUN_INTERRUPTED');
  assert.deepEqual(store.previous(store.begin('resume', first.id)), updated);
  assert.equal(store.count(second.id), 0);
});

test('conversation, owner and device scopes apply after restart and deletion cascades only to the selected checkpoint', async t => {
  const store = await fixture(t);
  const a = store.begin('first');
  const b = store.begin('second');
  const c = store.begin('third', undefined, other);
  for (const [run, request] of [[a, 'first'], [b, 'second'], [c, 'third']]) {
    store.save(run, { request });
    store.complete(run, 'needs_review', 'NO_PROGRESS');
  }
  store.restart();
  const next = run => ({ id: run.id, turn: run.turn + 1 });
  const hidden = { status: 404, code: 'CONVERSATION_NOT_FOUND' };
  assert.throws(() => store.previous(next(a), other), hidden);
  assert.throws(() => store.previous(next(a), { ...owner, devices: [randomUUID()] }), hidden);
  assert.throws(() => store.previous(next(c)), hidden);
  assert.deepEqual(store.previous(next(a)), { request: 'first' });
  store.remove(a.id);
  assert.equal(store.count(a.id), 0);
  assert.throws(() => store.previous(next(a)), hidden);
  assert.deepEqual(store.previous(next(b)), { request: 'second' });
  assert.deepEqual(store.previous(next(c), other), { request: 'third' });
});

test('a newer request without a checkpoint takes precedence over an older paused task', async t => {
  const store = await fixture(t);
  for (const [status, reason, expected] of [
    ['needs_review', 'DEVICE_LOCKED', { request: 'new' }],
    ['needs_review', 'NO_PROGRESS', { request: 'new', review: true }],
    ['failed', 'DEVICE_UNAVAILABLE', undefined],
    ['succeeded', undefined, undefined],
  ]) {
    const old = store.begin('old');
    store.save(old, { request: 'old', notes: ['old evidence'] });
    store.complete(old, 'needs_review', 'NO_PROGRESS');
    const newer = store.begin('new', old.id);
    store.complete(newer, status, reason);
    assert.deepEqual(store.previous(store.begin('continue', old.id)), expected, reason);
  }
});

test('uncertain actions override earlier safe evidence and repeated continuation never calls a model or phone', async t => {
  const store = await fixture(t);
  for (const [status, reason, inFlight] of [
    ['failed', 'ACTION_OUTCOME_UNKNOWN', false],
    ['needs_review', 'ACTION_REVIEW_REQUIRED', false],
    ['failed', 'RUN_INTERRUPTED', true],
    ['cancelled', 'CANCELLED', true],
  ]) {
    const request = '运行 demo.search@1 {"query":"猫咪"}';
    const first = store.begin(request);
    store.save(first, { request, review: inFlight });
    store.complete(first, status, reason);
    store.restart();
    for (const user of ['继续', 'resume']) {
      const resume = store.begin(user, first.id);
      const previous = store.previous(resume);
      assert.equal(previous?.review, true, reason);
      const unexpected = t.mock.fn(() => assert.fail('no dispatch or model call while awaiting review'));
      const result = await runConversation(
        { snapshot: unexpected, perform: unexpected }, 'android:' + phone.id, phone.platform,
        [{ user }], unexpected, AbortSignal.timeout(2000), unexpected, unexpected, () => true,
        undefined, false, undefined, undefined, { discover: unexpected, run: unexpected }, { previous, save: unexpected },
      );
      assert.equal(result.status, 'needs_review');
      assert.equal(result.reason, 'RESUME_REVIEW_REQUIRED');
      assert.equal(result.modelCalls, 0);
      assert.equal(unexpected.mock.callCount(), 0);
      store.complete(resume, result.status, result.reason);
    }
  }
});
