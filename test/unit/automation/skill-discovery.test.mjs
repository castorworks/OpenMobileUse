import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';

const platforms = ['android', 'harmony', 'ios'];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'omu-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'skills');
  await mkdir(directory);
  const define = async (id, options = {}) => {
    const skill = { schemaVersion: 1, id, version: 1, title: id, platforms, steps: [{ action: 'goHome' }], ...options };
    const file = join(directory, id + '@' + skill.version + '.json');
    await writeFile(file, JSON.stringify(skill));
    return file;
  };
  return { root, directory, define, catalog: new SkillCatalog(directory, skillFixtures) };
}

const ids = async (catalog, query, platform = 'android') =>
  (await catalog.discover(platform, query)).map(skill => skill.id + '@' + skill.version);

test('English and Chinese requests identify the intended workflow without matching generic words', async t => {
  const { catalog } = await fixture(t);
  for (const platform of platforms) {
    for (const query of ['打开设置', '请帮我进入系统设置。', 'Open Settings', 'Go to settings please', 'ＯＭＵ.OPEN-settings',
      '进入手机的设置页面', '打开系统的设置应用', 'Please open the settings app', '打开手机的设置', '打开手机里的设置',
      '请打开我的设置', '帮我打开 设置', '进入设置应用'])
      assert.deepEqual(await ids(catalog, query, platform), ['omu.open-settings@1'], query);
    for (const query of ['蓝牙', '看看蓝牙有没有打开', 'Bluetooth', 'Check Bluetooth settings please'])
      assert.deepEqual(await ids(catalog, query, platform), ['omu.bluetooth@1'], query);
    for (const query of ['', '蓝', '打开', '打开相册', '设置一个闹钟', '设置闹钟', '打开微信', 'please check the status',
      'bluetoothish', 'open camera', '打开手机', '查看开关状态', 'return to settings'])
      assert.deepEqual(await ids(catalog, query, platform), [], query);
  }
});

test('phone operations stay specific to the request and compatible with the active phone', async t => {
  const { catalog } = await fixture(t);
  for (const platform of platforms) {
    for (const [query, id] of [
      ['回到手机桌面', 'home'], ['go home', 'home'], ['收起键盘', 'dismiss-keyboard'],
      ['hide the keyboard', 'dismiss-keyboard'], ['show notifications', 'notifications'],
      ['打开通知栏', 'notifications'], ['pull to refresh', 'pull-to-refresh'],
    ]) assert.deepEqual(await ids(catalog, query, platform), ['omu.' + id + '@1'], query);
    for (const query of ['打开搜索', 'search', '查看通知权限', '关闭应用', '打开相机'])
      assert.deepEqual(await ids(catalog, query, platform), [], query);
    assert.deepEqual(await ids(catalog, 'go back', platform), platform === 'ios' ? [] : ['omu.back@1']);
    assert.deepEqual(await ids(catalog, 'open the app drawer', platform), platform === 'android' ? ['omu.app-drawer@1'] : []);
    assert.deepEqual(await ids(catalog, '系统搜索', platform), platform === 'android' ? [] : ['omu.system-search@1']);
    assert.deepEqual(await ids(catalog, '打开控制中心', platform), platform === 'ios' ?
      ['omu.control-center@1', 'omu.control-center-button@1'] : ['omu.control-center@1']);
  }
});

test('discovery selects the newest compatible revision and never substitutes a pinned revision', async t => {
  const { catalog, define } = await fixture(t);
  await define('demo.weather', { title: '天气预报', keywords: ['降水情况'] });
  await define('demo.weather', { title: '天气预报', version: 2, platforms: ['ios'] });
  await define('demo.weather', { title: '天气预报', version: 3, steps: [{ action: 'goHome', platforms: ['android'] }] });
  assert.deepEqual(await ids(catalog, '天气预报'), ['demo.weather@3']);
  assert.deepEqual(await ids(catalog, 'demo.weather', 'ios'), ['demo.weather@2']);
  assert.deepEqual(await ids(catalog, '天气预报', 'harmony'), ['demo.weather@1']);
  assert.deepEqual(await ids(catalog, '降水情况'), []);
  assert.deepEqual(await ids(catalog, 'Use demo.weather@1。'), ['demo.weather@1']);
  assert.deepEqual(await ids(catalog, '运行demo.weather@1，打开设置'), ['demo.weather@1']);
  assert.deepEqual(await ids(catalog, 'Use demo.weather@1 and demo.weather@3.'), ['demo.weather@1', 'demo.weather@3']);
  for (const pin of ['demo.weather@2', 'demo.weather@9', 'demo.weather@0', 'missing@1'])
    assert.deepEqual(await ids(catalog, pin + ' 天气预报'), []);
});

test('ranking is deterministic and only exposes bounded metadata without loading dependencies', async t => {
  const { catalog, define } = await fixture(t);
  for (let i = 6; i >= 1; i--) await define('demo.map' + i, { keywords: ['地图'] });
  await define('demo.atlas', {
    title: '地图',
    description: 'View an atlas',
    steps: [{ skillId: 'missing', skillVersion: 1 }, { action: 'input', text: 'private field' }],
  });
  const candidates = await catalog.discover('android', '地图');
  assert.deepEqual(candidates.map(x => x.id), ['demo.atlas', 'demo.map1', 'demo.map2', 'demo.map3', 'demo.map4']);
  assert.equal(candidates[0].description, 'View an atlas');
  assert.match(candidates[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(candidates), /steps|missing|private field/);
  assert.deepEqual(await ids(catalog, 'atlas'), ['demo.atlas@1']);
  await assert.rejects(catalog.resolve('demo.atlas', 1, 'android', candidates[0].fingerprint), /UNKNOWN_SKILL/);
  await define('demo.huge', { title: 'a'.repeat(1000), description: '检查余额' });
  const [summary] = await catalog.discover('android', '检查余额');
  assert.equal(summary.title.length, 120);
  const listed = (await catalog.list()).find(s => s.id === 'demo.huge');
  assert.deepEqual(listed, { id: 'demo.huge', version: 1, title: 'a'.repeat(1000), platforms });
  for (const skill of await catalog.list())
    assert.deepEqual(Object.keys(skill).sort(), ['id', ...(skill.parameters ? ['parameters'] : []), 'platforms', 'title', 'version']);
});

test('metadata is validated and no alternative fields are admitted by optional annotations', async t => {
  const { catalog, define } = await fixture(t);
  for (const fields of [
    { description: '' }, { description: 'abc\n' }, { description: null }, { description: 'x'.repeat(241) },
    { keywords: 'yes' }, { keywords: [] }, { keywords: [2] }, { keywords: ['   '] },
    { keywords: ['Word', ' word '] }, { keywords: ['x'.repeat(49)] },
    { keywords: Array.from({ length: 13 }, (_, i) => 'word' + i) },
    { keywords: ['打开微信'], hostCommand: 'forbidden' },
  ]) {
    await define('bad', fields);
    assert.deepEqual(await ids(catalog, 'bad@1'), []);
    await assert.rejects(catalog.resolve('bad', 1, 'ios'), /INVALID_SKILL/);
  }
});

test('discovery refreshes edited and removed manifests and verifies the selected file before resolving', async t => {
  const { catalog, define, directory } = await fixture(t);
  const path = await define('demo.flow', { keywords: ['日历'] });
  const [first] = await catalog.discover('ios', '日历');
  first.keywords[0] = '日记';
  first.platforms.length = 0;
  assert.deepEqual(await ids(catalog, '日历', 'ios'), ['demo.flow@1']);
  assert.deepEqual((await catalog.resolve(first.id, first.version, 'ios', first.fingerprint)).steps, [{ action: 'goHome' }]);
  await define('demo.flow', { keywords: ['日记'] });
  assert.deepEqual(await ids(catalog, '日历', 'ios'), []);
  const [next] = await catalog.discover('ios', '日记');
  assert.notEqual(next.fingerprint, first.fingerprint);
  await assert.rejects(catalog.resolve('demo.flow', 1, 'ios', first.fingerprint), /SKILL_CHANGED/);
  await define('demo.flow', { keywords: ['日记'], steps: [{ action: 'back' }] });
  await assert.rejects(catalog.resolve('demo.flow', 1, 'ios', next.fingerprint), /SKILL_CHANGED/);
  assert.deepEqual((await catalog.resolve('demo.flow', 1, 'ios')).steps, [{ action: 'back' }]);
  await unlink(path);
  assert.deepEqual(await ids(catalog, '日记'), []);
  await assert.rejects(catalog.resolve('demo.flow', 1, 'ios', next.fingerprint), /SKILL_CHANGED/);
  await define('omu.open-settings', { version: 99 });
  assert.deepEqual(await ids(catalog, 'omu.open-settings@99'), []);
  await define('demo.flow', { keywords: ['日记'] });
  assert.deepEqual(await ids(catalog, '日记'), ['demo.flow@1']);
  const moved = directory + '-moved';
  await rename(directory, moved);
  await symlink(moved, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await ids(catalog, '日记'), []);
});
