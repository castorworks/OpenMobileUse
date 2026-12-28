import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import sharp from 'sharp';
import { runConversation } from '../../helpers/intent.mjs';
import { activeTaskDevice } from '../../../dist/skills/readiness.js';
import { executeStep } from '../../../dist/execution/executor.js';

const awake = { power: 'awake', lock: 'unlocked' };
const sleeping = { power: 'asleep', lock: 'swipe' };
const item = (id, label) => ({ id, role: 'Text', labels: [label], editable: false, secret: false, enabled: true,
  focused: false, bounds: { x: 10, y: 60, width: 160, height: 40 } });
const detail = { app: 'example.reader', window: 'story', width: 240, height: 450, rotation: 0,
  controls: [item('heading', 'Story')] };
const lock = { ...detail, app: 'com.ohos.sceneboard', controls: [item('ScreenLockRootComponent', '')] };
const finish = ['finish', { evidence: 'foreground', message: 'Done' }];

function phone() {
  const d = {
    state: awake, view: detail, writes: [], controller: new AbortController(),
    screen: {
      async getLockState() { return d.state; },
      async wakeScreen() { d.writes.push('wake'); d.state = { ...d.state, power: 'awake' }; },
      async dismissLockScreen() { d.writes.push('dismiss'); d.state = awake; d.view = d.restored ?? detail; },
    },
    async snapshot() { return structuredClone(d.view); },
    async back() { d.writes.push('back'); d.view = { ...detail, window: 'list' }; },
    async perform() { d.writes.push('tap'); },
    async foregroundApp() { return d.view.app; },
  };
  return d;
}

async function run(d, plan, { platform = 'harmony', user = 'Go back', recognize } = {}) {
  const decisions = [], records = [], events = [], states = [];
  const decide = async (messages, tools, deadline, count) => {
    count();
    const observation = JSON.parse(messages.at(-1).content);
    const [name, args] = plan(observation, decisions.length, deadline);
    decisions.push(name);
    return { role: 'assistant', content: null, tool_calls: [{ id: 'a' + decisions.length, type: 'function',
      function: { name, arguments: chatArguments(name, observation.observationId, args) } }] };
  };
  const result = await runConversation(d, 'test', platform, [{ user }], decide, d.controller.signal,
    async step => records.push(step.action), (name, code) => events.push(code), () => true,
    undefined, false, undefined, recognize, { intent: { observeOnly: false, readOnly: true, requested: [] } },
    { save: value => states.push(structuredClone(value)) });
  return { result, records, events, decisions, states };
}

for (const platform of ['android', 'harmony']) {
  test(platform + ' sleep during decision is recovered before a guarded Back without any extra recording', async () => {
    const d = phone();
    const { result, records, states, decisions } = await run(d, (_, i) => {
      if (i) return finish;
      d.state = sleeping; // A sleeping phone can expose the previous app tree.
      return ['back', {}];
    }, { platform });
    assert.equal(result.status, 'succeeded', result.reason);
    assert.deepEqual(d.writes, ['wake', 'dismiss', 'back']);
    assert.deepEqual(decisions, ['back', 'finish']);
    assert.deepEqual(records, ['back', 'check']);
    assert.equal(states.at(-1).review, false);
    assert.ok(states.some(s => s.review));
  });
}

test('a lock observed during OCR discards the old image and scans again after recovery', async () => {
  const d = phone();
  d.screenshot = async () => sharp({ create: { width: detail.width, height: detail.height, channels: 3,
    background: 'white' } }).png().toBuffer();
  let reads = 0;
  const recognize = async () => {
    if (++reads === 1) { d.view = lock; d.state = sleeping; }
    return [{ x: 0.5, y: 0.6, text: reads === 1 ? 'Old evidence' : 'New evidence', confidence: 1 }];
  };
  const calls = [];
  const { result, records } = await run(d, (obs, i) => {
    calls.push(obs);
    return i === 0 ? ['read_screen_text', {}] : i === 1 ? ['back', {}] : finish;
  }, { recognize });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.ok(reads >= 2);
  assert.ok(!JSON.stringify(calls).includes('Old evidence'));
  assert.deepEqual(calls[1].screenText.map(t => t.text), ['New evidence']);
  assert.deepEqual(d.writes, ['wake', 'dismiss', 'back']);
  assert.deepEqual(records, ['back', 'check']);
});

test('a stale Back after waking is reported and the model can ask without replaying it', async () => {
  const d = phone();
  d.restored = { ...detail, app: 'other.app' };
  const seen = [];
  const { result, events, records, states } = await run(d, (obs, i, deadline) => {
    seen.push([obs.app, obs.lastBlocker?.outcome]);
    if (i) return ['stop_task', { message: 'The current app changed. Continue?' }];
    d.state = sleeping;
    return ['back', {}];
  });
  assert.equal(result.replyRequested, false);
  assert.deepEqual(seen, [
    [detail.app, undefined], ['other.app', 'STALE_OBSERVATION'],
  ]);
  assert.ok(events.includes('STALE_OBSERVATION'));
  assert.deepEqual(d.writes, ['wake', 'dismiss']);
  assert.deepEqual(records, []);
  assert.ok(!states.some(s => s.review));
});

test('a fresh Back decision after a stale wake sends and records just one gesture', async () => {
  const d = phone();
  d.restored = { ...detail, window: 'reloaded-story' };
  const { result, decisions, records, events } = await run(d, (_, i) => {
    if (!i) d.state = sleeping;
    return i === 0 || i === 1 ? ['back', {}] : finish;
  });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.ok(events.includes('STALE_OBSERVATION'));
  assert.deepEqual(decisions, ['back', 'back', 'finish']);
  assert.deepEqual(d.writes, ['wake', 'dismiss', 'back']);
  assert.deepEqual(records, ['back', 'check']);
});

test('unresolved locks, password challenges and iOS never authorize a gesture or in-flight checkpoint', async () => {
  for (const [platform, state, reason] of [
    ['ios', sleeping, 'DEVICE_LOCKED'],
    ['harmony', { power: 'asleep', lock: 'unknown' }, 'DEVICE_LOCKED'],
    ['android', { power: 'unknown', lock: 'swipe' }, 'DEVICE_LOCKED'],
    ['android', { power: 'asleep', lock: 'authentication' }, 'DEVICE_AUTH_REQUIRED'],
  ]) {
    const d = phone();
    const { result, states } = await run(d, obs => {
      d.state = state;
      return ['tap', { target: obs.controls[0].ref }];
    }, { platform });
    assert.equal(result.reason, reason);
    assert.deepEqual(d.writes, []);
    assert.ok(!states.some(s => s.review));
  }
});

test('a credential gate after wake, cancellation or an ambiguous receipt never replays a gesture', async () => {
  for (const stop of ['authentication', 'cancelled', 'unknown']) {
    const d = phone();
    d.screen.wakeScreen = async () => {
      d.writes.push('wake');
      if (stop === 'unknown') throw Error('ACTION_OUTCOME_UNKNOWN');
      if (stop === 'cancelled') d.controller.abort();
      d.state = { power: 'awake', lock: 'authentication' };
    };
    const { result, records } = await run(d, () => { d.state = sleeping; return ['back', {}]; });
    assert.equal(result.reason, { authentication: 'DEVICE_AUTH_REQUIRED', cancelled: 'CANCELLED',
      unknown: 'ACTION_OUTCOME_UNKNOWN' }[stop]);
    assert.deepEqual(d.writes, ['wake']);
    assert.deepEqual(records, []);
  }
});

test('an error after driver dispatch never enters the preflight recovery path', async () => {
  const d = phone();
  d.back = async () => { d.writes.push('back'); d.state = sleeping; throw Error('DEVICE_LOCKED'); };
  const { states, result } = await run(d, () => ['back', {}]);
  assert.equal(result.reason, 'DEVICE_LOCKED');
  assert.deepEqual(d.writes, ['back']);
  assert.equal(states.at(-1).review, true);
});

test('manual execution stays passive while a task can recover each new confirmed lock', async () => {
  const d = phone();
  const execute = device => executeStep(device, 'test', { kind: 'back' }, undefined, d.controller.signal);
  const task = activeTaskDevice(d, 'android', d.controller.signal);
  d.state = sleeping;
  await assert.rejects(execute(d), /DEVICE_LOCKED/);
  assert.deepEqual(d.writes, []);
  await execute(task);
  d.state = { power: 'awake', lock: 'swipe' };
  await execute(task);
  assert.deepEqual(d.writes, ['wake', 'dismiss', 'back', 'dismiss', 'back']);
});
