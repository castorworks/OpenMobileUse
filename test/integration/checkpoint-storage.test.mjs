import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runConversation } from '../../dist/ai/conversation/conversation.js';
import { ApiData } from '../../dist/storage/api-data.js';
import { RunStore } from '../../dist/storage/run-store.js';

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
    get data() { return data; },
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
  store.complete(first, 'failed', 'NO_PROGRESS');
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
    store.complete(run, 'failed', 'NO_PROGRESS');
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
    ['failed', 'DEVICE_LOCKED', { request: 'new' }],
    ['failed', 'NO_PROGRESS', { request: 'new', review: true }],
    ['failed', 'RUN_TIMEOUT', { request: 'new', review: true }],
    ['failed', 'DEVICE_UNAVAILABLE', undefined],
    ['succeeded', undefined, undefined],
  ]) {
    const old = store.begin('old');
    store.save(old, { request: 'old', notes: ['old evidence'] });
    store.complete(old, 'failed', 'NO_PROGRESS');
    const newer = store.begin('new', old.id);
    store.complete(newer, status, reason);
    assert.deepEqual(store.previous(store.begin('continue', old.id)), expected, reason);
  }
});

test('uncertain actions override earlier safe evidence and repeated continuation never calls a model or phone', async t => {
  const store = await fixture(t);
  for (const [status, reason, inFlight] of [
    ['failed', 'ACTION_OUTCOME_UNKNOWN', false],
    ['failed', 'ACTION_REVIEW_REQUIRED', false],
    ['failed', 'RUN_INTERRUPTED', true],
    ['failed', 'RUN_TIMEOUT', true],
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
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'RESUME_REVIEW_REQUIRED');
      assert.equal(result.modelCalls, 0);
      assert.equal(unexpected.mock.callCount(), 0);
      store.complete(resume, result.status, result.reason);
    }
  }
});

test('a hard timeout preserves verified item data across restart only for the same conversation', async t => {
  const store = await fixture(t);
  const request = 'Collect the first two products and their prices';
  const run = store.begin(request);
  const state = { request, review: false, goals: {
    completed: [], remaining: [request], readings: [null],
    findings: { kind: 'items', app: 'test.catalog', items: [{ title: 'Woven blanket', details: ['$10'], reviews: [] }] },
  } };
  store.save(run, state);
  store.complete(run, 'failed', 'RUN_TIMEOUT');
  store.restart();
  assert.deepEqual(store.previous(store.begin('continue', run.id)), state);
  assert.equal(store.previous(store.begin('continue')), undefined);
});

test('only a complete pre-dispatch Back lock receipt can clear an old collection review at read time', async t => {
  const store = await fixture(t);
  const search = '搜索鲜花，提取前两家店铺信息和评论';
  const request = '打开城市指南，' + search;
  // Frozen old worker output, independent of the current parser. An extra
  // instruction at the end of the request produced the same snapshot.
  const checkpoint = message => ({
    request: message, notes: [], review: true,
    goals: {
      completed: [], remaining: ['搜索「鲜花」', '提取前两家店铺信息和评论'], readings: [null, null],
      count: { collected: 0, required: 2 },
      collection: { required: 2, fields: [], needsDetails: true, reviewsPerItem: 1, needsReviews: true, items: [] },
      findings: { kind: 'items', app: '', items: [] },
      collectionApp: { name: '城市指南', app: 'example.guide' },
    },
  });
  const missing = store.begin(request);
  store.save(missing, checkpoint(request));
  store.complete(missing, 'failed', 'DEVICE_LOCKED');
  assert.equal(store.previous(store.begin('继续', missing.id)).review, true);

  const runs = new RunStore(store.data);
  const db = store.data.db;
  db.prepare('INSERT INTO service_devices (id,platform) VALUES (?,?)').run(phone.id, phone.platform);
  const resumable = ['ordinary lock', 'unnamed source', 'explicit bundle'];
  const messages = {
    'unnamed source': search, 'unexpected binding': search,
    'explicit bundle': '在example.guide' + search, 'wrong bundle': '在example.guide' + search,
    'extra task': request + '，然后发送给同事',
  };
  for (const scenario of [...resumable, 'authentication', 'not preparable', 'missing event', 'dispatched',
    'unknown outcome', 'wrong action', 'recording off', 'confirmed step', 'attempted skill', 'extra task',
    'missing binding', 'missing app', 'invalid app', 'wrong source', 'unexpected binding', 'wrong bundle',
    'saved items', 'legacy findings', 'changed query']) {
    const message = messages[scenario] ?? request;
    const run = store.begin(message);
    const state = checkpoint(message);
    if (scenario === 'attempted skill') state.attempted = ['old.workflow'];
    if (scenario === 'unnamed source' || scenario === 'missing binding') delete state.goals.collectionApp;
    if (scenario === 'explicit bundle' || scenario === 'wrong bundle') state.goals.collectionApp.name = 'example.guide';
    if (scenario === 'wrong bundle') state.goals.collectionApp.app = 'other.app';
    if (scenario === 'missing app') delete state.goals.collectionApp.app;
    if (scenario === 'invalid app') state.goals.collectionApp.app = 'invalid app';
    if (scenario === 'wrong source') state.goals.collectionApp.name = '其他应用';
    if (scenario === 'saved items') state.items = [{ title: '花店', details: [], reviews: [] }];
    if (scenario === 'legacy findings') state.goals.findings.items.push({ title: '花店', details: [], reviews: [] });
    if (scenario === 'changed query') state.goals.remaining[0] = '搜索「书店」';
    store.save(run, state);
    const input = { message, record: scenario !== 'recording off' };
    const frame = { stable: true, controls: [], blockedReason: 'DEVICE_LOCKED',
      screenState: { power: 'asleep', lock: scenario === 'authentication' ? 'authentication' : 'swipe' },
      availableSkills: scenario === 'not preparable' ? [] : ['wakeScreen', 'dismissLockScreen', 'ensureDeviceReady'] };
    db.prepare(`INSERT INTO service_runs
      (id,owner,deviceId,kind,status,reason,principal,request,job,createdAt,conversationId,result)
      VALUES (?,?,?,'chat','failed','DEVICE_LOCKED','{}',?,'{}',?,?,?)`)
      .run(run.runId, owner.subject, phone.id, JSON.stringify({ kind: 'chat', input }), new Date().toISOString(),
        run.id, JSON.stringify({ kind: 'chat', conversationId: run.id, turn: run.turn, confirmedStepCount: 0, frame }));
    runs.event(run.runId, 'run.status', { status: 'running' });
    runs.event(run.runId, 'run.progress', { name: 'activity', message: 'back' });
    runs.event(run.runId, 'run.progress', { name: 'read', status: scenario === 'dispatched' ? 'dispatched' :
      scenario === 'unknown outcome' ? 'ACTION_OUTCOME_UNKNOWN' : 'observed' });
    runs.event(run.runId, 'run.progress', { name: scenario === 'wrong action' ? 'tap' : 'back', status: 'DEVICE_LOCKED' });
    runs.event(run.runId, 'run.status', { status: 'failed', reason: 'DEVICE_LOCKED' });
    if (scenario === 'missing event') db.prepare('DELETE FROM service_events WHERE runId=? AND sequence=3').run(run.runId);
    if (scenario === 'confirmed step') db.prepare("INSERT INTO api_conversation_steps VALUES (?,1,?,'{}')").run(run.id, run.turn);
    store.complete(run, 'failed', 'DEVICE_LOCKED');
    const resumed = store.previous(store.begin('继续', run.id));
    assert.deepEqual(resumed, { ...state, review: !resumable.includes(scenario) }, scenario);
    const stored = db.prepare('SELECT body FROM api_checkpoints WHERE run_id=?').get(run.runId);
    assert.deepEqual(JSON.parse(stored.body), state, 'the stored evidence remains unchanged');
  }
});

test('a current authorization failure cannot clear a pending action review', async t => {
  const store = await fixture(t);
  const first = store.begin('Draft a reply');
  const state = { request: 'Draft a reply', review: true, wroteState: true, constraints: { forbiddenEffects: ['send'] } };
  store.save(first, state);
  store.complete(first, 'failed', 'ACTION_NOT_AUTHORIZED');
  store.restart();
  assert.deepEqual(store.previous(store.begin('continue', first.id)), state);
});

test('continue can resume an older pre-dispatch authorization pause', async t => {
  const store = await fixture(t);
  const request = '打开微信，给 ricl 发消息，说你好';
  const first = store.begin(request);
  store.save(first, { request, review: true, notes: ['微信'] });
  store.complete(first, 'failed', 'ACTION_NOT_AUTHORIZED');
  store.restart();
  assert.deepEqual(store.previous(store.begin('继续', first.id)), { request, review: false, notes: ['微信'] });
});

test('only current-owner successful navigation anchors are reused and deletion removes them', async t => {
  const store = await fixture(t);
  const app = 'example.chat';
  const record = (grant, label, status = 'succeeded') => {
    const run = store.begin('navigate', undefined, grant);
    store.data.recordConversationStep({ ...run, step: { action: 'tapImage', label, inApp: app,
      anchor: { rgb: Buffer.alloc(25 * 17 * 3, label.length).toString('base64'), dx: 12, dy: 8 } } });
    store.complete(run, status);
    return run;
  };
  const good = record(owner, '搜索（放大镜）');
  record(owner, '发送');
  record(owner, '返回', 'failed');
  record(other, 'Settings');
  store.restart();
  const current = store.begin('next');
  const matches = (grant, pkg = app) => store.data.navigationAnchors(grant, current.id, pkg).map(x => x.label);
  assert.deepEqual(matches(owner), ['搜索']);
  assert.deepEqual(matches(owner, 'other.app'), []);
  assert.deepEqual(matches({ ...owner, permissions: ['conversations:write'] }), []);
  store.remove(good.id);
  assert.deepEqual(matches(owner), []);
});

const wechat = 'com.tencent.mm';
const imageStep = (label, byte) => ({
  action: 'tapImage', inApp: wechat, label,
  anchor: { rgb: Buffer.alloc(25 * 17 * 3, byte).toString('base64'), dx: 12, dy: 8 },
});

test('only a dedicated WeChat category label is portable, never recent searches, row context or manual taps', async t => {
  const store = await fixture(t);
  const run = store.begin('导航');
  const category = imageStep('微信搜索视频分类', 1);
  const landmark = imageStep('搜索', 2);
  landmark.anchor.row = { offsetX: 25, rgb: imageStep('', 3).anchor.rgb };
  for (const step of [category, landmark, imageStep('最近在搜匹配项', 4), imageStep('视频', 5), imageStep('历史词', 6),
    { ...imageStep('搜索', 7), text: '私人输入' }, { ...category, inApp: 'other.app' }])
    store.data.recordConversationStep({ ...run, step });
  store.complete(run, 'succeeded');
  const manual = store.begin(undefined, run.id);
  store.data.recordConversationStep({ ...manual, step: imageStep('搜索', 8) });
  store.complete(manual, 'succeeded');
  const current = store.begin('新任务');
  assert.deepEqual(store.data.navigationAnchors(owner, current.id, wechat), [{ label: '视频', anchor: category.anchor }]);
  assert.deepEqual(store.data.navigationAnchors(owner, current.id, 'other.app'), []);
});

test('a timeout yields navigation anchors only after an adjacent, fully accounted safe continuation', async t => {
  const store = await fixture(t);
  new RunStore(store.data);
  store.data.db.prepare('INSERT INTO service_devices (id,platform) VALUES (?,?)').run(phone.id, phone.platform);
  const current = store.begin('新任务');
  const matches = (grant = owner) => store.data.navigationAnchors(grant, current.id, wechat).map(c => c.label);
  let tick = 0;
  function finish(run, message, steps, status, reason, options = {}) {
    for (const step of steps) store.data.recordConversationStep({ ...run, step });
    store.complete(run, status, reason);
    const request = { kind: 'chat', input: { message, record: options.record } };
    const result = { kind: 'chat', conversationId: run.id, turn: run.turn,
      confirmedStepCount: options.count ?? steps.length, autoContinuable: options.safe };
    const started = new Date(++tick * 1000).toISOString(), ended = new Date(++tick * 1000).toISOString();
    store.data.db.prepare(`INSERT INTO service_runs
      (id,owner,deviceId,kind,status,reason,principal,request,job,createdAt,startedAt,finishedAt,conversationId,result)
      VALUES (?,?,?,'chat',?,?,'{}',?,'{}',?,?,?,?,?)`).run(run.runId, owner.subject, phone.id,
      status, reason ?? null, JSON.stringify(request), started, started, ended, run.id, JSON.stringify(result));
  }
  for (const scenario of ['missing safe receipt', 'missing run', 'recording off', 'missing step', 'manual turn',
    'other device action', 'new task', 'unsafe before', 'unsafe after', 'failed continuation', 'safe']) {
    const first = store.begin('查找视频');
    const steps = [{ action: 'launchApp', app: wechat, inApp: 'launcher' },
      imageStep('搜索', 1), imageStep('最近在搜匹配项', 2), imageStep('微信搜索视频分类', 3)];
    if (scenario === 'unsafe before') steps.push({ action: 'input', text: '私人输入', inApp: wechat });
    finish(first, '查找视频', steps, 'failed', 'TIME_BUDGET', {
      safe: scenario === 'missing safe receipt' ? undefined : true,
      count: scenario === 'missing step' ? 5 : undefined,
      record: scenario === 'recording off' ? false : true,
    });
    assert.deepEqual(matches(), []);
    if (scenario === 'missing run') store.data.db.prepare('DELETE FROM service_runs WHERE id=?').run(first.runId);
    if (scenario === 'manual turn') store.complete(store.begin(undefined, first.id), 'succeeded');
    if (scenario === 'other device action') finish(store.begin('其他任务'), '其他任务', [], 'succeeded');
    const message = scenario === 'new task' ? '继续，改搜别的词' : '继续';
    const last = store.begin(message, first.id);
    finish(last, message, scenario === 'unsafe after' ? [imageStep('发送', 4)] :
      [{ action: 'checkImage', inApp: wechat }], scenario === 'failed continuation' ? 'failed' : 'succeeded');
    store.restart();
    assert.deepEqual(matches(), scenario === 'safe' ? ['搜索', '视频'] : [], scenario);
    assert.deepEqual(matches({ ...owner, permissions: ['conversations:write'] }), []);
    store.remove(first.id);
    assert.deepEqual(matches(), []);
  }
});
