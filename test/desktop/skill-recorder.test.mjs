import assert from 'node:assert/strict';
import test from 'node:test';
import { organizeSteps, controlCondition } from '../../desktop/renderer/scripts/recorder.mjs';
import { suggestions } from '../../desktop/renderer/scripts/bindings.mjs';
import { debugSelection } from '../../desktop/renderer/scripts/debug.mjs';
import { buildManifest } from '../../desktop/renderer/scripts/studio.mjs';
import { exportSkillFile, importSkillFile } from '../../desktop/main/workbench/skill-files.mjs';
import { describeTap, resolveLaunch } from '../../dist/automation/recording/manual.js';
import { resolvePortableSkill } from '../../dist/automation/workflows/portable.js';

const fields = { title: 'Demo', id: 'demo', version: 1, platforms: ['android'], keywords: '' };
const input = (text, value = '', replace = true) => ({
  action: 'input', id: 'query', inApp: 'app.demo', text, replace, reading: { value },
});
const tap = { action: 'tap', id: 'row', role: 'Button', reading: { label: 'Example' }, inApp: 'app.demo' };
const swipe = { action: 'swipe', inApp: 'app.demo', fromX: 0.5, toX: 0.51, fromY: 0.8, toY: 0.2 };
const record = (...steps) => steps.map(step => ({ step, segment: 0, list: 'list' }));

test('organizing retains the original stream and never merges across pauses, changed fields or unrelated lists', () => {
  const receipts = record(input('x'), input('Ex', 'x'), input('ample', 'Ex', false), swipe, swipe, tap);
  const original = structuredClone(receipts);
  assert.deepEqual(organizeSteps(receipts).map(item => item.step), [input('Example'),
    { action: 'findInList', inApp: 'app.demo', direction: 'up', label: 'Example' }, tap]);
  assert.deepEqual(organizeSteps(receipts, false).map(item => item.step), receipts.map(item => item.step));
  assert.deepEqual(receipts, original);
  receipts[1].segment = 1;
  receipts[4].list = undefined;
  assert.equal(organizeSteps(receipts).length, 6);
  assert.equal(organizeSteps(record(input('x'), input('next', 'changed'))).length, 2);
  assert.equal(organizeSteps(record(input('x'), { ...input('next', 'x'), id: 'other' })).length, 2);
});

test('one suggestion binds typed text, a unique result, list, waits and checks across API ZIP and JSON', async () => {
  const steps = [input('Example'), { action: 'findInList', label: 'Example', direction: 'up' },
    { action: 'waitFor', label: 'Example' }, structuredClone(tap),
    { action: 'check', label: 'Example', reading: { label: 'Example' } },
    { action: 'checkScreenText', text: 'Example' }, { action: 'tap', label: 'Example app' }];
  const [link] = suggestions(steps);
  assert.equal(link.count, 6);
  link.apply();
  const manifest = buildManifest(fields, steps);
  assert.equal(manifest.parameters.query.maxLength, 160);
  assert.ok(!JSON.stringify(manifest).includes('"Example"'));
  for (const format of ['json', 'zip']) {
    const file = await exportSkillFile(manifest, format);
    const resolved = await resolvePortableSkill(await importSkillFile(file.data), 'android', { query: '替换文字' });
    assert.deepEqual(resolved.steps.map(s => s.label || s.text), [...Array(6).fill('替换文字'), 'Example app']);
    assert.equal(resolved.steps[3].id, undefined);
    assert.equal(resolved.steps[3].role, 'Button');
  }
});

test('debugging keeps editor indices and passes only arguments used by the selected steps', async () => {
  const skill = buildManifest(fields, [input({ param: 'query' }), { action: 'goHome', platforms: ['ios'] },
    { action: 'tap', label: { param: 'target' } }, { action: 'check', label: 'Done' }]);
  const from = debugSelection(skill, 'android', 1);
  assert.deepEqual(from.indices, [2, 3]);
  assert.deepEqual(Object.keys(from.skill.parameters), ['target']);
  await resolvePortableSkill(from.skill, 'android', { target: 'Search' });
  assert.throws(() => debugSelection(skill, 'android', 1, true), /incompatibleTarget/);
  const single = debugSelection(skill, 'android', 3, true);
  assert.deepEqual(single.indices, [3]);
  assert.equal(single.skill.parameters, undefined);
  assert.equal(skill.steps.length, 4);
});

test('paused control checks bind a typed value, retain switch state and skip hidden, ambiguous and secret fields', async () => {
  const editor = { enabled: true, id: 'query', role: 'EditText', labels: [], editable: true, value: 'Original' };
  const toggle = { enabled: true, id: 'switch', role: 'Toggle', labels: ['Offline'], checked: true };
  const frame = { app: 'app.demo', controls: [editor, toggle, { ...editor, id: 'other', secret: true }] };
  const check = controlCondition(frame, 0, 'check');
  assert.deepEqual(check.reading, { value: 'Original' });
  assert.deepEqual(controlCondition(frame, 1, 'check').reading, { checked: true, label: 'Offline' });
  assert.equal(controlCondition(frame, 1, 'waitFor').reading, undefined);
  assert.equal(controlCondition(frame, 2, 'check'), undefined);
  assert.equal(controlCondition(frame, null, 'waitFor'), undefined);
  frame.controls.push({ ...editor });
  assert.equal(controlCondition(frame, 0, 'check'), undefined);
  const steps = [input('Original'), check];
  suggestions(steps)[0].apply();
  const manifest = buildManifest(fields, steps);
  assert.doesNotMatch(JSON.stringify(manifest), /Original/);
  const result = await resolvePortableSkill(manifest, 'android', { query: 'New' });
  assert.deepEqual(result.steps[1].reading, { value: 'New' });
});

test('native controls take precedence, launcher promotion requires a changed foreground, and raw taps remain recoverable', async () => {
  const view = { app: 'com.huawei.android.launcher', window: 'main', width: 100, height: 200, rotation: 0,
    controls: [{ role: 'Button', id: 'app', labels: ['Search'], enabled: true, clickable: true,
      bounds: { x: 0, y: 0, width: 25, height: 25 } }] };
  const signal = AbortSignal.timeout(3000);
  let frames = 0;
  const device = { screenshot: async () => { frames++; throw Error('NO_FRAME'); }, foregroundApp: async () => 'app.demo' };
  const step = await describeTap(device, 'test', view, { x: 0.1, y: 0.1 }, signal);
  assert.equal(step.id, 'app');
  assert.equal(frames, 0);
  const receipt = { step, launch: await resolveLaunch(device, step, signal) };
  assert.deepEqual(organizeSteps([receipt])[0].step, { action: 'launchApp', app: 'app.demo' });
  assert.deepEqual(organizeSteps([receipt], false)[0].step, step);
  const point = await describeTap(device, 'test', view, { x: 0.6, y: 0.6 }, signal);
  assert.equal(frames, 1);
  assert.equal(point.x, 0.6);
  assert.equal(point.screen.width, 100);
});
