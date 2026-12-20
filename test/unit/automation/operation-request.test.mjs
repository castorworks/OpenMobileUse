import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { SkillCatalog, parseSkillManifest } from '../../../dist/automation/workflows/catalog.js';
import { parseSkillInvocation } from '../../../dist/automation/workflows/discovery.js';
import { operationRequest } from '../../../dist/automation/workflows/operation-request.js';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';
import { compileScript } from '../../../dist/automation/runner.js';

const catalog = new SkillCatalog(join(skillFixtures, 'absent'), skillFixtures);
const examples = [
  ['find-in-list', '在列表中查找「地址」', 'Find "地址" in the list', { label: '地址', direction: 'up' }],
  ['find-in-list', '列表向上找到「地址」', 'Find above "地址" in the list', { label: '地址', direction: 'down' }],
  ['open-list-item', '打开列表项「收件箱」', 'Open row 收件箱', { label: '收件箱' }],
  ['swipe-row', '左滑列表行「待办」', 'Swipe left on row 待办', { label: '待办', direction: 'left' }],
  ['expand-section', '展开分组「更多」', 'Expand section 更多', { label: '更多' }],
  ['collapse-section', '收起分组「详情」', 'Collapse section 详情', { label: '详情' }],
  ['set-checked', '勾选「通知」', 'Check checkbox 通知', { label: '通知', checked: 'true' }],
  ['set-checked', '关闭开关「提醒」', 'Turn off switch 提醒', { label: '提醒', checked: 'false' }],
  ['select-multiple', '多选「音乐」、「旅行」', 'Check multiple 音乐|旅行', { labels: '音乐|旅行' }],
  ['open-picker', '打开下拉框「城市」', 'Open picker 城市', { label: '城市' }],
  ['choose-option', '选择选项「上海」', 'Choose option 上海', { label: '上海' }],
  ['pick-option', '在「城市」下拉框中选择「上海」', 'Choose 上海 from the 城市 picker', { label: '城市', option: '上海' }],
  ['set-slider', '将「亮度」滑块调到35%', 'Set slider 亮度 to 35%', { label: '亮度', percent: '35' }],
  ['fill-field', '在「备注」输入框中填入「发送」', 'Fill field 备注 with 发送', { label: '备注', text: '发送' }],
  ['wait-for-text', '等待文字「完成」出现', 'Wait for text 完成', { label: '完成' }],
  ['switch-app', '切换到「地图」', 'Switch to app 地图', { appName: '地图' }],
  ['handoff-text', '把当前输入框的文字填入「地图」的「搜索」输入框', 'Transfer current text to 搜索 in 地图',
    { appName: '地图', label: '搜索' }],
  ['dismiss-popup', '关闭弹窗', 'Dismiss the popup'],
  ['skip-ad', '跳过广告', 'Skip the ad'],
  ['recent-apps', '打开最近任务', 'Show recent apps'],
  ['scroll-to-top', '滚动到顶部', 'Scroll to the top'],
  ['scroll-to-bottom', '滚动到底部', 'Scroll to the bottom'],
];

for (const platform of ['android', 'ios', 'harmony']) {
  test(platform + ' discovers all everyday operations and binds literals from the user request', async () => {
    for (const [name, zh, en, skillArgs] of examples) {
      for (const query of [zh, en]) {
        const choices = await catalog.discover(platform, query);
        assert.equal(choices[0]?.id, 'omu.' + name, query);
        assert.deepEqual(choices[0].skillArgs, skillArgs, query);
      }
    }
  });
}

test('example catalog operations compile from explicit chat commands on all three platforms', async () => {
  for (const [name, , , args] of examples) {
    for (const verb of ['run', '运行']) {
      const command = verb + ' omu.' + name + '@1' + (args ? ' ' + JSON.stringify(args) : '');
      const request = parseSkillInvocation(command);
      assert.deepEqual(request.id, 'omu.' + name);
      assert.deepEqual(request.skillArgs, args);
      for (const platform of ['android', 'ios', 'harmony']) {
        const raw = await catalog.resolve(request.id, request.version, platform, undefined, request.skillArgs);
        const script = await compileScript(raw, platform);
        assert.equal(script.steps.length, 1, command);
      }
    }
  }
});

test('the documented installation example is self-contained and needs no presets', async () => {
  for (const page of ['skills.md', 'zh-CN/skills.md']) {
    const markdown = await readFile(new URL('../../../docs/' + page, import.meta.url), 'utf8');
    assert.doesNotMatch(markdown, /(?:运行|run|--skill) omu\./);
    const [, json] = markdown.match(/```json\s+([\s\S]+?)```/);
    const { summary, steps } = parseSkillManifest(json);
    assert.equal(summary.id, 'demo.settings');
    for (const platform of summary.platforms) {
      const script = await compileScript({ platform, steps: steps.map(step => step.command) }, platform);
      assert.equal(script.steps.length, 2);
    }
  }
});

test('literal binding rejects negations, questions and compound instructions', async () => {
  for (const query of ['不要勾选「通知」', '请问如何关闭弹窗', '切换到「地图」然后打开设置', '切换到地图并提交',
    '多选「音乐」', '勾选旅行？', '禁止跳过广告', '把当前输入框的内容填入「地图」的「搜索」并提交',
    'Do not dismiss the popup', 'Check music and send', 'Skip the ad then close the app']) {
    assert.equal(parseSkillInvocation(query) ?? operationRequest(query), undefined, query);
    assert.ok((await catalog.discover('android', query))
      .every(c => !['omu.dismiss-popup', 'omu.skip-ad', 'omu.handoff-text'].includes(c.id)), query);
  }
});

test('direct calls reject invalid enumerations, unsafe text and unexpected arguments', async () => {
  for (const [id, args] of [
    ['set-checked', { label: '音乐', checked: 'yes' }], ['set-slider', { label: '亮度', percent: '101' }],
    ['set-slider', { label: '亮度', percent: '1.1' }], ['swipe-row', { direction: 'up', label: '工作' }],
    ['find-in-list', { direction: 'left', label: '工作' }], ['select-multiple', { labels: '音乐|音乐' }],
    ['select-multiple', { labels: '音乐| |工作' }], ['fill-field', { label: '备注', text: 'abc\ue007' }],
    ['handoff-text', { appName: '地图', label: '搜索', text: '不能指定原文' }],
  ]) {
    await assert.rejects(catalog.discover('android', '运行 omu.' + id + '@1 ' + JSON.stringify(args)),
      /INVALID_SKILL_ARGUMENTS/, id);
  }
});
