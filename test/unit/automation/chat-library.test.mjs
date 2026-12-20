import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverChatSkills, resolveChatSkill } from '../../../dist/api/chat-skills.js';
import { ApiData } from '../../../dist/storage/api-data.js';

const owner = { subject: 'owner', permissions: ['scripts:read', 'scripts:write'], devices: ['*'] };
const script = { platform: 'harmony', steps: [{ action: 'launchApp', app: 'settings' }] };

async function library(t) {
  const directory = await mkdtemp(join(tmpdir(), 'omu-chat-library-'));
  const data = new ApiData(directory);
  t.after(async () => {
    data.close();
    await rm(directory, { recursive: true, force: true });
  });
  const catalog = { discover: async () => [] };
  return {
    data,
    create: title => data.createScript(owner, title, script, ['harmony']),
    find: (query, grant = owner, platform = 'harmony') =>
      discoverChatSkills(data, grant, catalog, platform, query),
    resolve: (item, grant = owner) => resolveChatSkill(data, grant, catalog, 'harmony', item),
  };
}

test('literal phone commands still work without presets and do not install callable skill IDs', async t => {
  const { find, resolve } = await library(t);
  for (const [message, step] of [
    ['关闭弹窗', { action: 'dismissPopup' }],
    ['跳过广告', { action: 'skipAd' }],
    ['把当前输入框的文字填入「地图」的「搜索」输入框', { action: 'handoffText', appName: '地图', label: '搜索' }],
  ]) {
    const [candidate] = await find(message);
    assert.deepEqual(await resolve(candidate), { platform: 'harmony', steps: [step] });
    assert.deepEqual(await find('run ' + candidate.id + '@1'), []);
    assert.deepEqual(await find(message, { permissions: [] }), []);
  }
});

test('recording discovery requires a user-supplied name, ownership, read scope and compatible platform', async t => {
  const { create, find, resolve } = await library(t);
  const saved = create('早间检查');
  const query = '运行脚本「早间检查」';
  const [skill] = await find(query);
  assert.equal(skill.id, 'script:' + saved.summary.id);
  assert.deepEqual(await resolve(skill), script);
  assert.equal('steps' in skill, false);
  assert.deepEqual(await find('请帮我回放早间检查脚本。'), [skill]);
  assert.deepEqual(await find('早间检查'), []);
  assert.deepEqual(await find(query, owner, 'ios'), []);
  const noScope = { ...owner, permissions: ['conversations:write'] };
  const stranger = { ...owner, subject: 'admin', permissions: ['*'] };
  for (const grant of [noScope, stranger]) {
    assert.deepEqual(await find(query, grant), []);
    assert.deepEqual(await find('run ' + skill.id, grant), []);
    await assert.rejects(resolve(skill, grant), /FORBIDDEN|SKILL_CHANGED/);
  }
});

test('revisions, duplicate names and archives cannot silently change a selected recording', async t => {
  const { data, create, find, resolve } = await library(t);
  const first = create('Morning check');
  const query = 'Please run my script "morning check"';
  const [original] = await find(query);
  const renamed = data.updateScript(owner, first.summary.id, first.etag, { title: 'Updated' });
  await assert.rejects(resolve(original), /SKILL_CHANGED/);
  assert.deepEqual(await find(query), []);
  const [newer] = await find('replay script Updated');
  assert.equal(newer.version, original.version + 1);
  create('Updated');
  assert.deepEqual(await find('run script Updated'), []);
  assert.deepEqual(await find('run ' + newer.id), [newer]);
  data.updateScript(owner, renamed.summary.id, renamed.etag, { archived: true });
  assert.deepEqual(await find('run ' + newer.id), []);
  await assert.rejects(resolve(newer), /SKILL_CHANGED/);
});
