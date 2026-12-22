import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { observationSignal } from '../../../dist/execution/observation.js';
import { RunCaptures } from '../../../dist/service/runs/capture.js';
import { RunExecution } from '../../../dist/service/runs/execution.js';

function fixture(kind, stopInPreview) {
  const events = [];
  const controller = new AbortController();
  let performed = 0;
  let screenshots = 0;
  const layer = { role: 'Dialog', labels: [], id: 'dialog', clickable: false, editable: false, enabled: true,
    secret: false, bounds: { x: 0, y: 0, width: 100, height: 100 } };
  const close = { ...layer, role: 'Button', labels: ['关闭'], id: 'close-popup', clickable: true,
    bounds: { x: 10, y: 10, width: 40, height: 30 } };
  const device = {
    snapshot: async () => ({ app: 'com.example', window: 'main', width: 100, height: 100, rotation: 0,
      controls: kind === 'chat' && !performed ? [layer, close] : [] }),
    screenshot: async () => {
      screenshots++;
      assert.ok(observationSignal());
      if (stopInPreview) controller.abort(Error(stopInPreview));
      observationSignal().throwIfAborted();
      throw Error('SCREENSHOT_UNAVAILABLE');
    },
    perform: async () => { performed++; },
    launch: async () => assert.fail('no launch expected'),
    back: async () => assert.fail('no Back expected'),
    foregroundApp: async () => 'com.example',
  };
  const input = kind === 'chat' ? { message: '关闭弹窗', record: false } : { step: { action: 'tap', x: 0.5, y: 0.5 } };
  const run = {
    row: { id: 'run', deviceId: 'phone' }, request: { kind, input, preview: true },
    job: { conversation: kind === 'chat' ? { id: 'conversation', turn: 1 } : undefined },
    platform: 'android', device, signal: controller.signal,
  };
  const artifacts = { save: async () => assert.fail('no failed preview should be published') };
  const captures = new RunCaptures({}, artifacts, 5_000, () => {});
  const results = { event: (_id, type, data) => events.push({ type, data }) };
  const execution = new RunExecution([], {}, captures, artifacts, results);
  return {
    controller, events, run, execute: () => execution.execute(run, () => run.signal.throwIfAborted()),
    performed: () => performed, screenshots: () => screenshots,
  };
}

test('a service deadline during optional preview keeps the verified step and one step result', async () => {
  const fixtureRun = fixture('step', 'RUN_TIMEOUT');
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.completedBeforePreview, true);
  assert.equal(result.result.captureError, 'OBSERVATION_TIMEOUT');
  assert.equal(fixtureRun.performed(), 1);
  assert.equal(fixtureRun.screenshots(), 1);
  assert.deepEqual(fixtureRun.events.filter(event => event.type === 'step.result').map(event => event.data.status), ['succeeded']);
});

test('a service deadline during optional preview keeps the verified chat answer', async () => {
  const fixtureRun = fixture('chat', 'RUN_TIMEOUT');
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.completedBeforePreview, true);
  assert.ok(result.result.answer);
  assert.equal(result.result.captureError, 'OBSERVATION_TIMEOUT');
  assert.equal(fixtureRun.performed(), 1);
  assert.equal(fixtureRun.screenshots(), 1);
});

test('explicit cancellation during a step preview is not reported as success', async () => {
  const fixtureRun = fixture('step', 'CANCELLED');
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reason, 'CANCELLED');
  assert.equal(result.completedBeforePreview, undefined);
  assert.equal(fixtureRun.performed(), 1);
  assert.deepEqual(fixtureRun.events.filter(event => event.type === 'step.result').map(event => event.data.status), ['cancelled']);
});

test('a real step timeout skips the preview and retains one failed result', async () => {
  const fixtureRun = fixture('step');
  fixtureRun.run.device.perform = async () => fixtureRun.controller.abort(Error('RUN_TIMEOUT'));
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'RUN_TIMEOUT');
  assert.equal(result.completedBeforePreview, undefined);
  assert.equal(fixtureRun.screenshots(), 0);
  assert.deepEqual(fixtureRun.events.filter(event => event.type === 'step.result').map(event => event.data.status), ['failed']);
});

test('an optional preview is skipped when little of the task deadline remains', async t => {
  t.mock.method(Date, 'now', () => 10_000);
  const fixtureRun = fixture('step');
  fixtureRun.run.row.deadlineAt = new Date(10_499).toISOString();
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.completedBeforePreview, true);
  assert.equal(fixtureRun.performed(), 1);
  assert.equal(fixtureRun.screenshots(), 0);
});

test('a preview budget aborts and settles the in-flight screenshot without aborting the task', async t => {
  t.mock.method(Date, 'now', () => 10_000);
  const fixtureRun = fixture('step');
  fixtureRun.run.row.deadlineAt = new Date(10_500).toISOString();
  let stopped = false;
  fixtureRun.run.device.screenshot = async () => {
    const signal = observationSignal();
    assert.ok(signal);
    try {
      await sleep(2_000, undefined, { signal });
      assert.fail('the optional screenshot should have been aborted');
    } finally {
      stopped = true;
    }
  };
  const result = await fixtureRun.execute();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.result.captureError, 'OBSERVATION_TIMEOUT');
  assert.equal(fixtureRun.run.signal.aborted, false);
  assert.equal(stopped, true);
});
