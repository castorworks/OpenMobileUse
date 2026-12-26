import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';
import { evaluateTasks, validateManifest } from '../../scripts/task-eval.mjs';

const deviceId = '24daed15-8513-4c91-989d-f8c276250c47';
const home = 'private.launcher';
const settings = 'com.android.settings';
const options = { deviceId, platform: 'android' };
const example = JSON.parse(await readFile(new URL('../../examples/benchmarks/settings.json', import.meta.url), 'utf8'));
const command = (env, ...args) => promisify(execFile)(process.execPath, ['scripts/task-eval.mjs', ...args], {
  env: { ...process.env, ...env }, windowsHide: true,
});
const frame = (app, controls = []) => ({ kind: 'capture', stable: true, app, controls });
const chat = (answer, modelCalls = 1) => ({ kind: 'chat', answer, modelCalls });

function stub(...replies) {
  const kinds = [];
  const dispatch = async request => {
    kinds.push(request.kind);
    const result = replies.shift();
    if (result instanceof Error) throw result;
    return { kind: request.kind, deviceId, status: 'succeeded', id: String(kinds.length),
      ...(result.status ? result : { result }) };
  };
  return { dispatch, kinds };
}

test('task eval defaults to offline even with a device, and rejects unknown or incomplete assertions', async () => {
  const env = { OMU_API_URL: 'invalid', OMU_API_TOKEN: '' };
  const plan = JSON.parse((await command(env, '--device', deviceId, '--repeat', '2')).stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.repeat, 2);
  assert.deepEqual(plan.tasks, ['read-foreground', 'open-settings', 'return-home']);
  for (const args of [['--live'], ['--live', '--device', deviceId, '--dry-run'], ['--repeat', '0']])
    await assert.rejects(command(env, ...args), error => error.code === 2 && error.stderr.includes('INVALID_OPTIONS'));
  const task = example.tasks[0];
  for (const tasks of [[], [task, task], [{ ...task, expect: {} }], [{ ...task, before: { app: '$unknown' } }],
    [{ ...task, readOnly: 'true' }],
    [{ ...task, expect: { app: '$initial', controls: [{ checked: true }] } }], [{ ...task, script: {} }]])
    assert.throws(() => validateManifest({ ...example, tasks }), /INVALID_/);
});

test('real CLI and API client collect fresh state between legs on a loopback fixture, without leaking content', async t => {
  const submitted = [], failures = [];
  let current = home, run;
  const server = createServer(async (req, res) => {
    const send = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    try {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      if (req.url === '/api/devices/' + deviceId) return send({ id: deviceId, state: 'available', platform: 'android' });
      if (req.url === '/api/runs') {
        assert.equal(req.method, 'POST');
        assert.ok(req.headers['idempotency-key']);
        let body = '';
        for await (const part of req) body += part;
        const { kind, input, ...rest } = JSON.parse(body);
        assert.deepEqual(rest, { deviceId, onBusy: 'reject' });
        const index = submitted.filter(k => k === 'chat').length % 3;
        submitted.push(kind);
        if (kind === 'chat') {
          assert.deepEqual(input, {
            message: example.tasks[index].message, record: false, modelProfile: 'demo', useImages: true,
            ...(index === 0 && { constraints: { mode: 'observe' } }),
          });
          if (index === 1) current = settings;
          if (index === 2) current = home;
        } else assert.deepEqual(input, {});
        run = { id: String(submitted.length), deviceId, status: 'succeeded', kind,
          result: kind === 'capture' ? frame(current) : chat(index ? 'private response' : home, 2) };
        return send({ id: run.id, status: 'queued' });
      }
      if (run.id === '2') {
        run.conversationId = 'test-conversation';
        if (req.url === '/api/runs/2') return send({ ...run, status: 'failed', reason: 'TIME_BUDGET',
          result: { ...chat('private progress', 5), continuedBy: 'child', autoContinuable: true, replyRequested: false } });
        run.id = 'child';
      }
      assert.equal(req.url, '/api/runs/' + run.id);
      return send(run);
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { OMU_API_URL: 'http://127.0.0.1:' + server.address().port, OMU_API_TOKEN: 'fixture-token' };
  const { stdout } = await command(env, '--device', deviceId, '--live', '--model-profile', 'demo', '--vision', '--repeat', '2');
  assert.deepEqual(failures, []);
  const { summary, rows } = JSON.parse(stdout);
  assert.deepEqual(submitted, Array.from({ length: 6 }, () => ['capture', 'chat', 'capture']).flat());
  assert.equal(summary.passed, 6);
  assert.equal(summary.modelCalls, 17);
  assert.equal(rows[0].modelCalls, 7);
  assert.deepEqual(rows[0].runIds, ['2', 'child']);
  assert.equal(summary.successRate, 1);
  assert.equal(summary.falsePositiveShare, 0);
  assert.ok(summary.p95Ms >= summary.p50Ms);
  assert.ok(rows.every(row => row.verified && row.beforeRunId !== row.afterRunId));
  assert.doesNotMatch(stdout, /private|fixture-token|com\.android|不要/);
});

test('token counts include continuations and failed attempts without guessing missing counters', async () => {
  const first = { reportedCalls: 3, promptTokens: 240, completionTokens: 50, cachedTokens: 70, cacheMissTokens: 170 };
  const last = { reportedCalls: 1, promptTokens: 100, completionTokens: 20, cachedTokens: 0 };
  const { dispatch } = stub(
    frame(home), { status: 'succeeded', result: { ...chat(home), tokenUsage: last }, chain: {
      segments: [{ runId: 'a' }, { runId: 'b' }], modelCalls: 4, tokenUsage: first,
    } }, frame(home),
    frame(home), { status: 'failed', result: { ...chat('', 2), tokenUsage: { ...last, raw: 'private' } } }, frame(home),
  );
  const { rows, summary } = await evaluateTasks(example, options, dispatch);
  assert.deepEqual(rows[0].tokenUsage, first);
  assert.deepEqual(rows[1].tokenUsage, last);
  assert.equal(summary.modelCalls, 6);
  assert.deepEqual(summary.tokenUsage, { reportedCalls: 4, promptTokens: 340, completionTokens: 70, cachedTokens: 70 });
});

test('a success claim without visiting Settings is a false positive, even if the phone is already home', async () => {
  const { dispatch, kinds } = stub(frame(home), chat(home), frame(home), frame(home), chat('done', 2), frame(home));
  const { rows, summary } = await evaluateTasks(example, options, dispatch);
  assert.equal(rows[1].reason, 'APP_MISMATCH');
  assert.equal(summary.falsePositives, 1);
  assert.equal(summary.falsePositiveShare, 0.5);
  assert.equal(summary.successRate, 0.5);
  assert.equal(summary.modelCalls, 3);
  assert.equal(summary.tokenUsage, undefined);
  assert.equal(kinds.length, 6);
  const wrong = stub(frame(home), chat('wrong'), frame(home));
  const result = await evaluateTasks({ ...example, tasks: [example.tasks[0]] }, options, wrong.dispatch);
  assert.equal(result.rows[0].reason, 'ANSWER_MISMATCH');
  assert.equal(result.summary.falsePositives, 1);
});

test('state checks require unique controls, matching values and a real transition', async () => {
  const control = { id: 'mode', labels: ['Mode'], role: 'Switch', checked: true, value: 'on' };
  const task = { id: 'state', message: 'Open the mode panel', before: { app: settings },
    expect: { app: settings, controls: [{ id: 'mode', label: 'Mode', role: 'Switch', checked: true, value: 'on' }] } };
  const manifest = { schemaVersion: 1, tasks: [task] };
  for (const [controls, expected] of [
    [[control], undefined], [[], 'MISSING_CONTROL_1'], [[control, { ...control, checked: false }], 'AMBIGUOUS_CONTROL_1'],
    [[{ ...control, checked: false }], 'CHECKED_MISMATCH_1'], [[{ ...control, value: 'off' }], 'VALUE_MISMATCH_1'],
  ]) {
    const { dispatch } = stub(frame(settings), chat('ok'), frame(settings, controls));
    const { rows: [row] } = await evaluateTasks(manifest, options, dispatch);
    assert.equal(row.reason, expected);
    assert.equal(row.verified, !expected);
  }
  for (const before of [frame(home), frame(settings, [control]), { ...frame(settings), blockedReason: 'DEVICE_LOCKED' }]) {
    const { dispatch, kinds } = stub(before);
    const { summary } = await evaluateTasks(manifest, options, dispatch);
    assert.deepEqual(kinds, ['capture']);
    assert.equal(summary.attempted, 0);
    assert.equal(summary.successRate, null);
  }
});

test('unavailable evidence, uncertain actions and review requests are distinct from false positives', async () => {
  for (const [result, final, outcome, reason] of [
    [chat(home), { ...frame(home), stable: false }, 'error', 'UNSTABLE_CAPTURE'],
    [chat(home), Error('API_TIMEOUT'), 'error', 'API_TIMEOUT'],
    [{ status: 'failed', reason: 'ACTION_OUTCOME_UNKNOWN' }, undefined, 'error', 'ACTION_OUTCOME_UNKNOWN'],
    [{ status: 'failed', result: chat(home) }, frame(home), 'failed', undefined],
  ]) {
    const { dispatch, kinds } = stub(frame(home), result, final);
    const { rows: [row], summary } = await evaluateTasks(example, options, dispatch);
    assert.equal(row.outcome, outcome);
    assert.equal(row.reason, reason);
    assert.equal(summary.unverified, outcome === 'error' ? 1 : 0);
    assert.equal(summary.falsePositiveShare, null);
    assert.equal(summary.passed, 0);
    assert.equal(kinds.length, final ? 3 : 2);
  }
});
