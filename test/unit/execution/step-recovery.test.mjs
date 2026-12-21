import assert from 'node:assert/strict';
import test from 'node:test';
import { executeStep, guardObservation, observationId, screenAvailable } from '../../../dist/execution/steps.js';

const identity = 'android:action-test';
const app = 'example.editor';
function control(id, overrides = {}) {
  return {
    id,
    labels: [],
    role: 'Button',
    enabled: true,
    focused: false,
    editable: false,
    secret: false,
    bounds: { x: 0, y: 0, width: 30, height: 10 },
    ...overrides,
  };
}
function view(controls, foreground = app) {
  return { app: foreground, window: 'main', rotation: 0, width: 200, height: 400, controls };
}

test('system back on a video tolerates its ticking clock and checks the page before dispatch', async () => {
  const back = { kind: 'back' };
  const video = control('player', {
    role: 'Text', labels: ['0:12 / 2:15', 'First video'], clickable: false,
    bounds: { x: 0, y: 0, width: 200, height: 400 },
  });
  const search = control('search', { labels: ['Search'], clickable: true });
  const original = view([video, search]);
  let next = original, dispatches = 0;
  const device = { snapshot: async () => next, back: async () => { dispatches++; } };
  const execute = (before) => executeStep(
    device, identity, back, guardObservation(identity, before, back, screenAvailable),
  );
  const tick = { ...video, labels: ['0:13 / 2:15', 'First video'] };
  next = view([tick, search]);
  await execute(original);
  next = view([{ ...video, labels: ['1:00'] }, search]);
  await execute(view([{ ...video, labels: ['0:59'] }, search]));
  for (next of [
    view([{ ...tick, labels: ['0:13 / 3:45', 'First video'] }, search]),
    view([{ ...tick, labels: ['0:13 / 2:15', 'Other video'] }, search]),
    view([tick, { ...search, enabled: false }]),
    view([tick, { ...search, labels: ['Cancel'] }]),
    { ...view([tick, search]), window: 'another' },
    view([tick, search], 'example.other'),
  ]) await assert.rejects(execute(original), /STALE_OBSERVATION/);
  next = view([tick, search, control('confirm', { role: 'Dialog' })]);
  await assert.rejects(execute(original), /STALE_OBSERVATION/);
  // A timestamp on a button or a list entry can identify the user's selected item.
  for (const attributes of [{ clickable: true }, { bounds: search.bounds }]) {
    next = view([{ ...tick, ...attributes }, search]);
    await assert.rejects(execute(view([{ ...video, ...attributes }, search])), /STALE_OBSERVATION/);
  }
  assert.equal(dispatches, 2);
});

test('a disabled button cannot be tapped until a fresh observation shows it enabled', async () => {
  let reads = 0;
  const taps = [];
  const device = {
    async snapshot() {
      return view([control('first', { enabled: ++reads > 1 })]);
    },
    async perform(step, current, node) {
      assert.ok(node.enabled);
      taps.push(node.id);
    },
  };
  const step = { kind: 'tap', selector: { id: 'first' } };
  await assert.rejects(executeStep(device, identity, step), /ELEMENT_DISABLED/);
  assert.deepEqual(taps, []);
  assert.equal((await executeStep(device, identity, step)).status, 'succeeded');
  assert.deepEqual(taps, ['first']);
});

for (const change of ['app', 'value']) {
  test('a stale observation cannot redirect a rejected input to a changed ' + change, async () => {
    let attempts = 0;
    const device = {
      async snapshot() {
        const field = control('query', {
          role: 'TextInput',
          editable: true,
          focused: true,
          value: attempts && change === 'value' ? 'edited' : '',
        });
        return view([field], attempts && change === 'app' ? 'example.other' : app);
      },
      async perform() {
        attempts++;
        throw Error('INPUT_TARGET_CHANGED');
      },
    };
    const step = { kind: 'input', selector: { id: 'query' }, text: 'X' };
    const guard = guardObservation(identity, await device.snapshot(), step);
    await assert.rejects(executeStep(device, identity, step, guard), /INPUT_TARGET_CHANGED/);
    await assert.rejects(executeStep(device, identity, step, guard), /STALE_OBSERVATION/);
    assert.equal(attempts, 1);
  });
}

test('an unknown action outcome stays terminal even if its cause is a stale target', async () => {
  let attempts = 0;
  await assert.rejects(executeStep({
    snapshot: async () => view([control('button')]),
    async perform() {
      attempts++;
      throw Error('ACTION_OUTCOME_UNKNOWN: STALE_OBSERVATION');
    },
  }, identity, { kind: 'tap', selector: { id: 'button' } }), /ACTION_OUTCOME_UNKNOWN: STALE_OBSERVATION/);
  assert.equal(attempts, 1);
});

test('launch waits for two consecutive matching foreground reads without launching again', async () => {
  const reads = [app, Error('FOREGROUND_APP_UNAVAILABLE'), app, app];
  let launches = 0;
  const result = await executeStep({
    snapshot: async () => view([]),
    async launch() {
      launches++;
      return app;
    },
    async foregroundApp() {
      assert.ok(reads.length);
      const observed = reads.shift();
      if (observed instanceof Error) throw observed;
      return observed;
    },
  }, identity, { kind: 'launch', app });
  assert.equal(result.status, 'succeeded');
  assert.equal(launches, 1);
  assert.equal(reads.length, 0);
});

for (const state of ['visible', 'hidden']) {
  test('waitFor ' + state + ' polls past a duplicated control', async () => {
    let reads = 0;
    const result = await executeStep({
      async snapshot() {
        if (++reads === 1) return view([control('item'), control('item')]);
        return view(state === 'visible' ? [control('item')] : []);
      },
    }, identity, { kind: 'waitFor', selector: { id: 'item' }, state, timeoutMs: 2000 });
    assert.equal(result.status, 'succeeded');
    assert.equal(reads, 2);
  });
}

test('waitFor rejects an explicitly stale observation even after a transient snapshot error', async () => {
  const observation = observationId(identity, view([control('before')]));
  let reads = 0;
  await assert.rejects(executeStep({
    async snapshot() {
      if (++reads === 1) throw Error('FOREGROUND_WINDOW_AMBIGUOUS');
      return view([control('item')]);
    },
  }, identity, { kind: 'waitFor', selector: { id: 'item' }, state: 'visible', timeoutMs: 2000 },
  observation), /STALE_OBSERVATION/);
  assert.equal(reads, 2);
});
