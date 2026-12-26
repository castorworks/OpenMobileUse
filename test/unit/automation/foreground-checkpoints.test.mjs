import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { parse } from 'yaml';
import sharp from 'sharp';
import { parseTask, runTask } from '../../../dist/automation/tasks/task.js';
import { verifiedAndroidVisualView, visualView } from '../../../dist/perception/capture.js';

const source = 'example.feed', app = 'example.messages';
const checkpoint = { name: 'messagesVisible', app, foreground: true, afterAction: 'open' };
const definition = (step = { action: 'launchApp', app }, checks = [checkpoint]) => ({
  schemaVersion: 1, id: 'test.foreground', goal: 'Switch applications and confirm the destination.',
  apps: [source, app], actions: [{ name: 'open', app: source, step }], checkpoints: checks,
  limits: { turns: 1, ms: 5000 },
});
const native = (id, extra = {}) => ({
  app: id, window: '.ui.Main', width: 100, height: 200, rotation: 0, controls: [], layout: null, ...extra,
});
const png = await sharp({ create: { width: 100, height: 200, channels: 3, background: 'white' } }).png().toBuffer();
const frame = (id, n, extra = {}, protect = verifiedAndroidVisualView) =>
  protect(native(id, { windowIdentity: 'window-' + id, visualEditorInactive: true, ...extra }), 'pixels-' + n, png);

test('the API and parser accept exactly one checkpoint type and require a matching launch or switch for foreground', async () => {
  const { components } = parse(readFileSync(new URL('../../../docs/openapi.yaml', import.meta.url), 'utf8'));
  const Ajv = createRequire(import.meta.url)('ajv/dist/2020.js').default;
  const validate = new Ajv({ strict: false }).compile({ components, $ref: '#/components/schemas/TaskDefinition' });
  const target = { id: 'heading' };
  for (const check of [checkpoint, { ...checkpoint, window: '.ui.Main' },
    { name: 'heading', app, afterAction: 'open', target }]) {
    const task = definition(undefined, [check]);
    assert.ok(validate(task), JSON.stringify(validate.errors));
    await parseTask(task, 'android');
  }
  for (const check of [
    ...[{ foreground: false }, { foreground: 'true' }, { target }, { state: 'hidden' }, { afterOutcome: 'WAIT_TIMEOUT' },
      { window: '' }, { window: '.*' }, { window: 'app/.Activity' }].map(patch => ({ ...checkpoint, ...patch })),
    { name: 'bad', app, afterAction: 'open', window: '.ui.Main', target },
  ]) {
    const task = definition(undefined, [check]);
    assert.equal(validate(task), false);
    await assert.rejects(parseTask(task, 'android'), /INVALID_CHECKPOINT/);
  }
  for (const step of [{ action: 'tap', id: 'open' }, { action: 'switchApp', app: source },
    { action: 'launch', app: source }, { action: 'waitFor', id: 'heading' }])
    await assert.rejects(parseTask(definition(step), 'android'), /INVALID_CHECKPOINT/);
  for (const platform of ['harmony', 'ios']) {
    await parseTask(definition(), platform);
    await assert.rejects(parseTask(definition(undefined, [{ ...checkpoint, window: '.ui.Main' }]), platform),
      /INVALID_CHECKPOINT/);
  }
});

async function run({ step, checks, start = () => native(source), destination = () => native(app), receipt = app } = {}) {
  const task = await parseTask(definition(step, checks), 'android');
  const calls = [], writes = [];
  let before = 0, after = 0;
  const device = {
    snapshot: async () => writes.length ? destination(++after) : start(++before),
    foregroundApp: async () => writes.length ? receipt : source,
    async launch(action, guard) { guard?.(action.app); writes.push(action.kind); return receipt; },
    async perform(action) { writes.push(action.kind); },
    screenshot: assert.fail,
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    calls.push(JSON.stringify({ messages, tools }));
    const { observationId } = JSON.parse(messages.findLast(m => m.role === 'user').content);
    return { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: {
      name: 'act', arguments: JSON.stringify({ observationId, action: 'open' }),
    } }] };
  };
  const result = await runTask(device, 'android:test', task, decide, false, AbortSignal.timeout(5000));
  return { result, calls, writes, after };
}

test('foreground and declared activity share two protected observations without sending screen content to the model', async () => {
  const checks = [checkpoint, { ...checkpoint, name: 'activity', window: app + '.ui.Main' }];
  const { result, calls, writes, after } = await run({ checks,
    start: () => native(source, { controls: [{ id: 'private', labels: ['private conversation'] }] }),
    destination: n => frame(app, n),
  });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(result.evidence.map(e => e.name), ['messagesVisible', 'activity']);
  assert.equal(result.evidence[1].window, app + '.ui.Main');
  assert.deepEqual(writes, ['launch']);
  assert.equal(after, 2);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /private conversation|pixels-|image_url|\.ui\.Main/);
});

test('foreground requires a matching successful receipt and a stable destination window', async () => {
  for (const patch of [{ window: '.Other' }, { rotation: 90 }, { height: 202 }, { windowIdentity: 'new' }]) {
    const { result } = await run({ destination: n => native(app, n === 2 ? patch : {}) });
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.evidence, []);
  }
  const wrongApp = await run({ receipt: source });
  assert.equal(wrongApp.result.reason, 'APP_NOT_FOREGROUND');
  const wrongActivity = await run({ checks: [{ ...checkpoint, window: '.Other' }] });
  assert.equal(wrongActivity.result.status, 'failed');
});

test('an untrusted or moving-window visual observation never confirms a foreground or absent-element checkpoint', async () => {
  for (const destination of [
    n => frame(app, n, {}, visualView),
    n => structuredClone(frame(app, n)),
    n => frame(app, n, { windowIdentity: 'win' + n }),
    n => frame(app, n, { visualEditorInactive: false }),
    n => n === 1 ? frame(app, n) : native(app),
  ]) {
    const { result } = await run({ destination });
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.evidence, []);
  }
  const { result } = await run({ destination: n => frame(app, n), checks: [checkpoint,
    { name: 'absent', app, afterAction: 'open', target: { id: 'notFound' }, state: 'hidden' }] });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.missing, ['absent']);
});

test('changing pixels authorize only a named launch or switch between protected views of the same idle window', async () => {
  for (const action of ['launchApp', 'switchApp']) {
    const { result, writes } = await run({ step: { action, app }, start: n => frame(source, n) });
    assert.equal(result.status, 'succeeded', result.reason);
    assert.equal(writes.length, 1);
  }
  for (const start of [
    n => frame(source, n, {}, visualView),
    n => frame(source, n, n === 2 ? { windowIdentity: 'changed' } : {}),
    n => frame(source, n, n === 3 ? { visualEditorInactive: false } : {}),
    n => frame(source, n, n === 3 ? { width: 200 } : {}),
  ]) {
    const { result, writes } = await run({ start });
    assert.equal(result.actions[0].outcome, 'STALE_OBSERVATION');
    assert.deepEqual(writes, []);
  }
  for (const step of [{ action: 'tap', x: .2, y: .3 },
    { action: 'swipe', fromX: .5, fromY: .8, toX: .5, toY: .2 }]) {
    const { result, writes } = await run({ start: n => frame(source, n), step,
      checks: [{ name: 'title', app, afterAction: 'open', target: { id: 'title' } }] });
    assert.equal(result.actions[0].outcome, 'STALE_OBSERVATION');
    assert.deepEqual(writes, []);
  }
});
