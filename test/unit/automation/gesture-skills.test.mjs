import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';

const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
const point = { x: '0.25', y: '1.0' };
const path = { fromX: '0.6', fromY: '0.8', toX: '0.60', toY: '0' };
const numbers = { fromX: 0.6, fromY: 0.8, toX: 0.6, toY: 0 };
const gestures = [
  ['long-press', '长按一条消息', 'Press and hold a message', point, { action: 'longPress', x: 0.25, y: 1 }],
  ['double-tap', '双击照片', 'Double-tap the photo', point, { action: 'doubleTap', x: 0.25, y: 1 }],
  ['place-cursor', '把光标移到输入框中间', 'Move the cursor into the middle', { x: '0.45', y: '0.3' },
    { action: 'placeCursor', x: 0.45, y: 0.3 }],
  ['drag', '把图标拖到左边', 'Drag this icon to the left', path, { action: 'drag', ...numbers }],
  ['precise-swipe', '精准滑动', 'Swipe from here to there', { ...path, durationMs: '100' },
    { action: 'swipe', ...numbers, durationMs: 100 }],
  ['local-scroll', '局部滚动', 'Scroll within this panel', path, { action: 'swipe', ...numbers, durationMs: 350 }],
];

for (const platform of ['android', 'harmony', 'ios']) {
  test(platform + ' discovers only the requested gesture and binds its current coordinates', async () => {
    for (const [name, zh, en, args, step] of gestures) {
      const id = 'omu.' + name;
      for (const query of [zh, en]) {
        const candidates = await catalog.discover(platform, query);
        assert.deepEqual(candidates.map(skill => skill.id), [id], query);
        const [candidate] = candidates;
        assert.equal(candidate.skillArgs, undefined);
        const doc = await catalog.resolve(id, 1, platform, candidate.fingerprint, args);
        assert.deepEqual(doc, { platform, steps: [step] });
      }
      const [exact] = await catalog.discover(platform, '运行 ' + id + '@1 ' + JSON.stringify(args));
      assert.deepEqual(exact.skillArgs, args);
      await assert.rejects(catalog.discover(platform, '运行 ' + id + '@1'), /INVALID_SKILL_ARGUMENTS/);
    }
  });
}

test('gesture arguments require normalized decimal strings, distinct points and bounded durations', async () => {
  async function rejects(id, args) {
    await assert.rejects(catalog.resolve(id, 1, 'ios', undefined, args), /INVALID_SKILL_ARGUMENTS/);
    await assert.rejects(catalog.discover('ios', 'run ' + id + '@1 ' + JSON.stringify(args)), /INVALID_SKILL_ARGUMENTS/);
  }
  for (const x of [0, '', ' 0', '0.1 ', 'NaN', '1e-1', '0x1', '1.00000000000000001', '.5', '00', '-0.5', '2'])
    await rejects('omu.long-press', { ...point, x });
  await rejects('omu.double-tap', { x: '0.5' });
  await rejects('omu.place-cursor', { ...point, y: '1.2' });
  await rejects('omu.place-cursor', { ...point, id: 'other-field' });
  await rejects('omu.drag', { ...path, toY: '0.80' });
  await rejects('omu.local-scroll', { ...path, durationMs: '100' });
  for (const durationMs of [99, '99', '3001', '0100', '100.0', '1e3', '+100'])
    await rejects('omu.precise-swipe', { ...path, durationMs });
  const max = await catalog.resolve('omu.precise-swipe', 1, 'ios', undefined, { ...path, durationMs: '3000' });
  assert.equal(max.steps[0].durationMs, 3000);
});

test('text editing menu accepts only explicit, known commands', async () => {
  const id = 'omu.edit-menu';
  assert.deepEqual(await catalog.discover('android', '复制'), []);
  for (const command of ['selectAll', 'copy', 'cut', 'paste']) {
    const [item] = await catalog.discover('android', 'run omu.edit-menu@1 ' + JSON.stringify({ command }));
    const result = await catalog.resolve(id, 1, 'android', item.fingerprint, item.skillArgs);
    assert.deepEqual(result.steps, [{ action: 'editMenu', commandName: command }]);
  }
  for (const command of ['Copy', 'copy ', 'delete', 'send', 'select'])
    await assert.rejects(catalog.resolve(id, 1, 'ios', undefined, { command }), /INVALID_SKILL_ARGUMENTS/);
});

test('gesture and menu bindings are private to their intended bundled manifests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-bindings-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const custom = new SkillCatalog(dir);
  for (const name of ['long-press', 'place-cursor', 'edit-menu']) {
    const manifest = JSON.parse(await readFile(join(skillFixtures, 'omu.' + name + '@1.json'), 'utf8'));
    for (const id of [manifest.id, 'demo.' + name]) {
      await writeFile(join(dir, id + '@1.json'), JSON.stringify({ ...manifest, id }));
      await assert.rejects(custom.resolve(id, 1, 'android'), /INVALID_SKILL$/);
    }
  }
  assert.deepEqual(await custom.list(), []);
  assert.deepEqual(await custom.discover('ios', '长按'), []);
});
