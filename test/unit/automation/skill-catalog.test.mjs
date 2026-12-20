import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';
import { compileScript } from '../../../dist/automation/runner.js';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';

const platforms = ['android', 'ios', 'harmony'];
const home = { action: 'goHome' };
const ref = (skillId, skillVersion = 1) => ({ skillId, skillVersion });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'omu-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'skills');
  const bundled = join(root, 'bundled');
  const put = async (id, overrides = {}, folder = directory) => {
    const skill = { schemaVersion: 1, id, version: 1, title: id, platforms, steps: [home], ...overrides };
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, id + '@' + skill.version + '.json'), JSON.stringify(skill));
  };
  return { directory, bundled, put, catalog: new SkillCatalog(directory) };
}

test('bundled workflows compile for every declared phone platform', async t => {
  const { directory } = await fixture(t);
  const catalog = new SkillCatalog(directory, skillFixtures);
  const skills = await catalog.list();
  assert.ok(skills.some(skill => skill.id === 'omu.open-settings'));
  assert.ok(skills.some(skill => skill.id === 'omu.bluetooth'));
  const samples = {
    x: '0.2', y: '0.4', fromX: '0.5', fromY: '0.8', toX: '0.5', toY: '0.25',
    durationMs: '325', command: 'selectAll', text: 'example',
    label: 'Test', appName: 'Notes', checked: 'true', percent: '50', option: 'Example', labels: 'One|Two',
  };
  for (const skill of skills) {
    const args = skill.parameters && Object.fromEntries(Object.keys(skill.parameters).map(key =>
      [key, key === 'direction' ? skill.id === 'omu.find-in-list' ? 'up' : 'left' : samples[key]]));
    for (const platform of skill.platforms) {
      const doc = await catalog.resolve(skill.id, skill.version, platform, undefined, args);
      const plan = await compileScript(doc, platform);
      assert.ok(plan.steps.length);
      if (skill.id === 'omu.bluetooth') assert.equal(plan.kind, 'bluetooth');
    }
  }
});

test('skill discovery is lazy and lists only valid versioned metadata', async t => {
  const { directory, put, catalog } = await fixture(t);
  assert.deepEqual(await catalog.list(), []);
  await assert.rejects(catalog.resolve('first', 1, 'ios'), /UNKNOWN_SKILL/);
  await put('last');
  await put('first', { version: 2 });
  await put('first', { version: 11, title: '回到桌面' });
  await put('wrong-id', { id: 'other' });
  await put('extra', { code: 'doSomething()' });
  await put('future', { schemaVersion: 2 });
  await put('empty', { steps: [] });
  await put('no-title', { title: '  ' });
  await put('invalid', { platforms: ['ios', 'other'] });
  await writeFile(join(directory, 'bad@1.json'), '{');
  await mkdir(join(directory, 'folder@1.json'));
  assert.deepEqual(await catalog.list(), [
    { id: 'first', version: 11, title: '回到桌面', platforms },
    { id: 'first', version: 2, title: 'first', platforms },
    { id: 'last', version: 1, title: 'last', platforms },
  ]);
  await assert.rejects(catalog.resolve('first', 1, 'ios'), /UNKNOWN_SKILL/);
  for (const id of ['wrong-id', 'extra', 'future', 'empty', 'no-title', 'invalid', 'bad', 'folder'])
    await assert.rejects(catalog.resolve(id, 1, 'ios'), /INVALID_SKILL/);
});

test('catalog expands exact revisions in order, selecting only active platform branches', async t => {
  const { catalog, put } = await fixture(t);
  await put('start', { version: 2, steps: [
    ref('start'), { ...ref('unused'), platforms: ['ios'] },
    { action: 'launch', app: 'settings', platforms: ['android', 'harmony'] }, ref('start'),
  ] });
  await put('start');
  for (const platform of ['android', 'harmony']) {
    const script = await catalog.resolve('start', 2, platform);
    assert.deepEqual(script, { platform, steps: [home, { action: 'launch', app: 'settings' }, home] });
    assert.equal((await compileScript(script, platform)).steps.length, 3);
  }
  await assert.rejects(catalog.resolve('start', 2, 'ios'), /UNKNOWN_SKILL/);
  await put('unused', { platforms: ['android'] });
  await assert.rejects(catalog.resolve('start', 2, 'ios'), /SKILL_PLATFORM_MISMATCH/);
  await put('unused', { steps: [{ ...home, platforms: ['harmony'] }] });
  await assert.rejects(catalog.resolve('start', 2, 'ios'), /SKILL_PLATFORM_MISMATCH/);
  await put('unused', { steps: [{ action: 'dismissKeyboard' }] });
  const ios = await catalog.resolve('start', 2, 'ios');
  assert.deepEqual(ios.steps, [home, { action: 'dismissKeyboard' }, home]);
  assert.equal((await compileScript(ios, 'ios')).steps.length, 3);
});

test('bundled namespace has no override or implicit fallback between roots', async t => {
  const { directory, bundled, put } = await fixture(t);
  const catalog = new SkillCatalog(directory, bundled);
  await put('omu.home', { title: 'bundled' }, bundled);
  await put('omu.home', { steps: [{ action: 'back' }] });
  await put('omu.shadow');
  await put('hidden', {}, bundled);
  await put('app.flow', { steps: [ref('omu.home')] });
  assert.deepEqual((await catalog.list()).map(item => item.title), ['app.flow', 'bundled']);
  assert.deepEqual(await catalog.resolve('app.flow', 1, 'android'), { platform: 'android', steps: [home] });
  for (const id of ['omu.shadow', 'hidden']) await assert.rejects(catalog.resolve(id, 1, 'ios'), /UNKNOWN_SKILL/);
  assert.deepEqual((await new SkillCatalog(directory).resolve('omu.home', 1, 'android')).steps, [{ action: 'back' }]);
  const service = new SkillCatalog(directory, false);
  assert.deepEqual((await service.list()).map(skill => skill.id), ['app.flow']);
  assert.deepEqual(await service.discover('android', 'run omu.home@1'), []);
  for (const id of ['omu.home', 'app.flow']) await assert.rejects(service.resolve(id, 1, 'android'), /UNKNOWN_SKILL/);
});

test('catalog rejects paths, invalid revisions, prototype keys and ambiguous references', async t => {
  const { catalog, put } = await fixture(t);
  for (const id of ['../escape', 'sub\\path', 'C:/root', 'a@1', 'A', 'a'.repeat(65), '__proto__', null])
    await assert.rejects(catalog.resolve(id, 1, 'ios'), /INVALID_SKILL/);
  for (const version of [0, -1, 1.1, 2147483648, '1', NaN])
    await assert.rejects(catalog.resolve('foo', version, 'ios'), /INVALID_SKILL/);
  for (const step of [
    null, {}, { skillVersion: 1 }, { skillId: 'x' }, ref('../escape'), ref('x', 0),
    { ...ref('x'), ...home }, { ...home, platforms: [] }, { ...home, observation: '0'.repeat(64) },
    { command: home }, { ...home, reading: JSON.parse('{"__proto__":{"unsafe":1}}') },
    { ...home, screen: { anchors: [{ constructor: { prototype: {} } }] } },
  ]) {
    await put('bad', { steps: [step] });
    await assert.rejects(catalog.resolve('bad', 1, 'ios'), /INVALID_SKILL/);
  }
  assert.equal(Object.prototype.unsafe, undefined);
});

test('catalog rejects linked roots and files', async t => {
  const { directory, bundled, catalog, put } = await fixture(t);
  await put('outside', {}, bundled);
  await symlink(bundled, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await catalog.list(), []);
  await assert.rejects(catalog.resolve('outside', 1, 'ios'), /INVALID_SKILL/);
  assert.deepEqual(await new SkillCatalog(directory + sep).list(), []);
  const files = await fixture(t);
  await mkdir(files.directory);
  try {
    await symlink(join(bundled, 'outside@1.json'), join(files.directory, 'outside@1.json'), 'file');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.diagnostic('File symlinks require Windows developer mode');
    throw error;
  }
  assert.deepEqual(await files.catalog.list(), []);
  await assert.rejects(files.catalog.resolve('outside', 1, 'ios'), /INVALID_SKILL/);
});

test('catalog bounds cycles, depth, total steps and expanded bytes including repeated files', async t => {
  const { catalog, put } = await fixture(t);
  await put('a', { steps: [ref('b')] });
  await put('b', { steps: [ref('a')] });
  await assert.rejects(catalog.resolve('a', 1, 'ios'), /INVALID_SKILL/);
  await put('a0');
  for (let i = 1; i <= 8; i++) await put('a' + i, { steps: [ref('a' + (i - 1))] });
  assert.deepEqual((await catalog.resolve('a7', 1, 'ios')).steps, [home]);
  await assert.rejects(catalog.resolve('a8', 1, 'ios'), /INVALID_SKILL/);
  await put('row', { steps: Array(501).fill(home) });
  await put('many', { steps: [ref('row'), ref('row')] });
  await assert.rejects(catalog.resolve('many', 1, 'ios'), /INVALID_SKILL/);
  await put('huge', { steps: [{ action: 'input', text: 'a'.repeat(1024 * 1024) }] });
  await assert.rejects(catalog.resolve('huge', 1, 'ios'), /INVALID_SKILL/);
  await put('large', { steps: [{ action: 'input', text: 'a'.repeat(900000) }] });
  await put('repeat', { steps: Array(5).fill(ref('large')) });
  await assert.rejects(catalog.resolve('repeat', 1, 'ios'), /INVALID_SKILL/);
});
