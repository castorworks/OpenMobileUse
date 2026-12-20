import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { SkillCatalog } from '../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../helpers/skill-fixtures.mjs';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { translatePage } from '../../desktop/renderer/i18n/index.mjs';
import { createLibrary } from '../../desktop/renderer/scripts/library.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const entry = {
  id: 'demo.search', version: 3, title: 'Search', platforms: ['android'],
  parameters: { query: { type: 'string', maxLength: 6 } },
};

test('desktop accepts required skill text before submission and keeps arguments out of titles', async t => {
  const requests = [];
  const api = new ApiClient({ token: 'test', fetch: async url => {
    if (url.pathname === '/api/skills') return Response.json({ items: [entry] });
    assert.fail(url.pathname);
  } });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  workbench.submit = async (_api, _signal, request) => {
    requests.push(request);
    return { id: 'run' };
  };
  workbench.watch = (_api, _signal, _run, display) => assert.equal(display.title, 'Search · demo.search v3');
  const [item] = await workbench.skills();
  assert.deepEqual(item, entry);
  const choice = { skillId: item.id, skillVersion: item.version, title: item.title };
  await assert.rejects(workbench.start('phone', 'script', { ...choice, skillArgs: { query: 1 } }), /INVALID_SKILL_ARGUMENTS/);
  const skillArgs = { query: 'books' };
  await workbench.start('phone', 'script', { ...choice, skillArgs });
  assert.deepEqual(requests, [{ deviceId: 'phone', kind: 'script', preview: true,
    input: { skillId: item.id, skillVersion: item.version, skillArgs } }]);
});

async function skillLibrary(t, entries) {
  const elements = new Map();
  function node() {
    return {
      dataset: {}, value: '', children: [], isConnected: true, focus() {}, setAttribute() {},
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setCustomValidity(value) { this.issue = value; },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); },
      querySelectorAll() { return []; },
    };
  }
  const $ = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  globalThis.document = { createElement: node };
  t.after(() => { delete globalThis.document; });
  const starts = [], messages = [];
  let catalogRequests = 0;
  const ui = createSession({
    async skills() {
      catalogRequests++;
      return entries;
    },
    start: (...args) => starts.push(args),
  }, $);
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', available: true, model: 'Fixture', platform: 'android' }];
  ui.workspaceMode = 'script';
  const library = createLibrary(ui, {
    busy: (_id, work) => work(), setJournal() {},
    status: { feedback: (...args) => messages.push(args) },
  });
  await library.refreshScripts();
  assert.equal(catalogRequests, 0);
  assert.equal($('script-list').children.some(row => row.dataset.skillId), false);
  await $('skills-installed').onclick();
  assert.equal(catalogRequests, 1);
  return { $, ui, starts, messages };
}

test('built-in phone operations are searchable by either title in both display languages', async t => {
  const entries = await new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures).list();
  const { $ } = await skillLibrary(t, entries);
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  function search(text) {
    $('script-search').value = text;
    $('script-search').oninput();
    return $('script-list').children.map(row => row.dataset.skillId);
  }
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, page);
    assert.deepEqual(search('收起键盘'), ['omu.dismiss-keyboard']);
    assert.deepEqual(search('App drawer'), ['omu.app-drawer']);
    assert.deepEqual(search('控制中心'), ['omu.control-center', 'omu.control-center-button']);
    assert.deepEqual(search('长按'), ['omu.long-press']);
    assert.deepEqual(search('Double tap'), ['omu.double-tap']);
    assert.deepEqual(search('移动光标'), ['omu.place-cursor']);
    assert.deepEqual(search('Drag and drop'), ['omu.drag']);
    assert.deepEqual(search('精准滑动'), ['omu.precise-swipe']);
    assert.deepEqual(search('局部滚动'), ['omu.local-scroll']);
    assert.deepEqual(search('追加文字'), ['omu.append-text']);
    assert.deepEqual(search('Replace all text'), ['omu.replace-text']);
    assert.deepEqual(search('清空当前输入框'), ['omu.clear-text']);
    assert.deepEqual(search('粘贴'), ['omu.edit-menu']);
    assert.deepEqual(search('Copy'), ['omu.edit-menu']);
    assert.deepEqual(search('在列表中查找'), ['omu.find-in-list']);
    assert.deepEqual(search('scroll to top'), ['omu.scroll-to-top']);
    assert.deepEqual(search('右滑列表项'), ['omu.swipe-row']);
    assert.deepEqual(search('多选'), ['omu.select-multiple']);
    assert.deepEqual(search('选择日期'), ['omu.choose-option']);
    assert.deepEqual(search('checkbox'), ['omu.set-checked']);
    assert.deepEqual(search('跳过广告'), ['omu.skip-ad']);
    assert.deepEqual(search('Switch to an app'), ['omu.switch-app']);
    assert.deepEqual(search('跨应用填入'), ['omu.handoff-text']);
    assert.deepEqual(search('app switcher'), ['omu.recent-apps']);
    assert.deepEqual(search('omu.drag@1'), ['omu.drag']);
    search('');
    for (const [i, row] of $('script-list').children.entries()) {
      const title = row.children[1].children[0].textContent;
      if (language === 'en') assert.equal(title, entries[i].title);
      else assert.match(title, /\p{Script=Han}/u, entries[i].id);
    }
  }
});

async function phoneOperations(t, extras = []) {
  const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
  const entries = [...await catalog.list(), ...extras];
  const { $, starts } = await skillLibrary(t, entries);
  function open(id) {
    const entry = entries.find(item => item.id === id);
    const row = $('script-list').children.find(item => item.dataset.skillId === id);
    row.children[2].onclick();
    const fields = $('skill-fields').children;
    const labels = fields.filter(node => node.children.length);
    const inputs = Object.fromEntries(Object.keys(entry.parameters).map((key, i) => [key, labels[i].children[0]]));
    $('skill-form').reportValidity = () => Object.values(inputs).every(input => input.value && !input.issue);
    function submit(values) {
      for (const [key, value] of Object.entries(values)) {
        inputs[key].value = value;
        inputs[key].oninput?.();
      }
      $('skill-form').onsubmit({ preventDefault() {} });
    }
    return { inputs, labels, submit, hint: fields.find(node => !node.children.length)?.textContent };
  }
  return { open, starts, catalog };
}

test('list directions and check states require explicit choices and reach the catalog as strings', async t => {
  const { open, starts, catalog } = await phoneOperations(t);
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  for (const language of ['en', 'zh-CN']) {
    translatePage(language, page);
    const zh = language === 'zh-CN';
    for (const [id, key, values, captions] of [
      ['omu.find-in-list', 'direction', ['up', 'down'], zh ? [/手指上滑.*下方/, /手指下滑.*上方/] : [/up.*below/, /down.*above/]],
      ['omu.swipe-row', 'direction', ['left', 'right'], zh ? [/左滑/, /右滑/] : [/left/, /right/]],
      ['omu.set-checked', 'checked', ['true', 'false'], zh ? [/选中/, /取消选中/] : [/Checked/, /Unchecked/]],
    ]) {
      const { inputs, submit } = open(id);
      const select = inputs[key];
      assert.equal(select.required, true);
      assert.deepEqual(select.children.map(option => option.value), ['', ...values]);
      captions.forEach((pattern, i) => assert.match(select.children[i + 1].textContent, pattern));
      const before = starts.length;
      submit({ label: 'Music' });
      assert.equal(starts.length, before);
      const value = values[Number(zh)];
      submit({ [key]: value });
      const args = starts.at(-1)[2].skillArgs;
      assert.deepEqual(args, { label: 'Music', [key]: value });
      const { steps } = await catalog.resolve(id, 1, 'android', undefined, args);
      assert.equal(steps[0][key], key === 'checked' ? value === 'true' : value);
    }
  }
});

test('slider and checkbox forms validate whole percentages and distinct pipe-separated names', async t => {
  const { open, starts } = await phoneOperations(t);
  const slider = open('omu.set-slider');
  assert.equal(slider.inputs.percent.inputMode, 'numeric');
  for (const percent of ['-1', '101', '02', ' 1', '1.0', '1e1', '1%']) slider.submit({ label: 'Scale', percent });
  assert.equal(starts.length, 0);
  assert.match(slider.inputs.percent.issue, /0 to 100/);
  slider.submit({ percent: '0' });
  open('omu.set-slider').submit({ label: 'Scale', percent: '100' });
  assert.deepEqual(starts.map(call => call[2].skillArgs.percent), ['0', '100']);
  const multi = open('omu.select-multiple');
  assert.match(multi.hint, /2 to 8.*\|/);
  for (const labels of ['One', 'A|', 'A| |B', 'A| A ', '1|2|3|4|5|6|7|8|9']) multi.submit({ labels });
  assert.equal(starts.length, 2);
  assert.match(multi.inputs.labels.issue, /2 to 8/);
  multi.submit({ labels: 'A | B' });
  open('omu.select-multiple').submit({ labels: '1|2|3|4|5|6|7|8' });
  assert.deepEqual(starts.slice(2).map(call => call[2].skillArgs.labels), ['A | B', '1|2|3|4|5|6|7|8']);
});

test('named fields, picker options and handoff use localized labels and send only requested parameters', async t => {
  const { open, starts } = await phoneOperations(t);
  const page = { documentElement: {}, querySelectorAll: () => [] };
  t.after(() => translatePage('en', page));
  for (const language of ['en', 'zh-CN']) {
    translatePage(language, page);
    const zh = language === 'zh-CN';
    for (const [id, args, patterns] of [
      ['omu.pick-option', { label: 'Color', option: 'Blue' }, zh ? [/选择器/, /选项/] : [/Picker/, /Option/]],
      ['omu.fill-field', { label: 'Title', text: '  Test  ' }, zh ? [/输入框/, /文字/] : [/Field/, /Text/]],
      ['omu.switch-app', { appName: 'Notes' }, zh ? [/应用名称/] : [/App name/]],
      ['omu.handoff-text', { appName: 'Notes', label: 'Title' }, zh ? [/应用名称/, /空白输入框/] : [/App name/, /Empty field/]],
    ]) {
      const { hint, labels, submit } = open(id);
      if (id === 'omu.handoff-text')
        assert.match(hint, zh ? /当前聚焦.*空白.*不提交/ : /currently focused.*empty.*Nothing will be submitted/);
      patterns.forEach((pattern, i) => assert.match(labels[i].textContent, pattern));
      submit(args);
      assert.deepEqual(starts.at(-1)[2].skillArgs, args);
    }
  }
});

test('custom skills with similarly named fields retain ordinary string inputs', async t => {
  const args = { direction: 'north', percent: 'abc', checked: 'hello', labels: 'one' };
  const parameters = Object.fromEntries(Object.keys(args).map(key => [key, { type: 'string', maxLength: 10 }]));
  const { open, starts } = await phoneOperations(t, [{ ...entry, version: 1, parameters }]);
  const { inputs, submit } = open(entry.id);
  assert.ok(Object.values(inputs).every(input => !input.children.length && !input.inputMode));
  submit(args);
  assert.deepEqual(starts[0][2].skillArgs, args);
});

test('gesture forms validate normalized positions and duration, preserving string arguments', async t => {
  const entries = await new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures).list();
  const item = entries.find(entry => entry.id === 'omu.precise-swipe');
  const { $, starts } = await skillLibrary(t, [item]);
  $('script-list').children[0].children[2].onclick();
  const [hint, ...fields] = $('skill-fields').children;
  assert.match(hint.textContent, /0\.5/);
  const inputs = Object.fromEntries(Object.keys(item.parameters).map((key, i) => [key, fields[i].children[0]]));
  assert.equal(inputs.fromX.inputMode, 'decimal');
  assert.equal(inputs.durationMs.inputMode, 'numeric');
  $('skill-form').reportValidity = () => Object.values(inputs).every(input => !!input.value && !input.issue);
  function submit(values) {
    for (const [key, value] of Object.entries(values)) {
      inputs[key].value = value;
      inputs[key].oninput();
    }
    $('skill-form').onsubmit({ preventDefault() {} });
  }
  submit({ fromX: '0.50', fromY: '0', toX: '0.5', toY: '0.0', durationMs: '320' });
  assert.match(inputs.toY.issue, /end point/);
  submit({ fromY: '1.2', toY: '0.9', durationMs: '3001' });
  assert.ok(inputs.fromY.issue && inputs.durationMs.issue);
  submit({ fromY: '1e-1', durationMs: '100' });
  assert.ok(inputs.fromY.issue);
  assert.equal(starts.length, 0);
  submit({ fromY: '1' });
  assert.deepEqual(starts[0][2].skillArgs, { fromX: '0.50', fromY: '1', toX: '0.5', toY: '0.9', durationMs: '100' });
});

test('cursor placement uses normalized screen coordinates and explains how the app places the caret', async t => {
  const entries = await new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures).list();
  const item = entries.find(entry => entry.id === 'omu.place-cursor');
  const { $, starts } = await skillLibrary(t, [item]);
  $('script-list').children[0].children[2].onclick();
  const [hint, ...fields] = $('skill-fields').children;
  assert.match(hint.textContent, /screen coordinates.*app determines/);
  const [x, y] = fields.map(field => field.children[0]);
  assert.equal(x.inputMode, 'decimal');
  assert.equal(y.inputMode, 'decimal');
  $('skill-form').reportValidity = () => !x.issue && !y.issue;
  x.value = '0.44';
  y.value = '300';
  y.oninput();
  $('skill-form').onsubmit({ preventDefault() {} });
  assert.equal(starts.length, 0);
  y.value = '0.10';
  y.oninput();
  $('skill-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(starts[0][2].skillArgs, { x: '0.44', y: '0.10' });
});

test('editing commands require an explicit choice and only send the command name', async t => {
  const entries = await new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures).list();
  const item = entries.find(entry => entry.id === 'omu.edit-menu');
  const { $, starts } = await skillLibrary(t, [item]);
  const page = { documentElement: {}, querySelectorAll: () => [] };
  translatePage('zh-CN', page);
  t.after(() => translatePage('en', page));
  $('script-list').children[0].children[2].onclick();
  const select = $('skill-fields').children[0].children[0];
  assert.equal(select.required, true);
  assert.deepEqual(select.children.map(option => option.value), ['', 'selectAll', 'copy', 'cut', 'paste']);
  assert.deepEqual(select.children.slice(1).map(option => option.textContent), ['全选', '复制', '剪切', '粘贴']);
  $('skill-form').reportValidity = () => !!select.value;
  $('skill-form').onsubmit({ preventDefault() {} });
  assert.equal(starts.length, 0);
  select.value = 'copy';
  $('skill-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(starts[0][2].skillArgs, { command: 'copy' });
});

test('focused field edits preserve whitespace and clear needs no text argument', async t => {
  const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
  const entries = (await catalog.list()).filter(item => /^omu\.(append|replace|clear)-text$/.test(item.id));
  const { $, starts } = await skillLibrary(t, entries);
  const text = '  备忘录  ';
  for (const row of $('script-list').children) {
    const id = row.dataset.skillId;
    await row.children[2].onclick();
    if (id !== 'omu.clear-text') {
      const input = $('skill-fields').children[0].children[0];
      input.value = text;
      input.oninput();
      $('skill-form').reportValidity = () => !!input.value && !input.issue;
      $('skill-form').onsubmit({ preventDefault() {} });
    }
    const { skillId, skillVersion, skillArgs } = starts.at(-1)[2];
    assert.equal(skillId, id);
    const { steps } = await catalog.resolve(id, skillVersion, 'android', undefined, skillArgs);
    assert.deepEqual(steps, [{ action: 'input', text: id === 'omu.clear-text' ? '' : text, replace: id !== 'omu.append-text' }]);
  }
  assert.equal(starts.length, 3);
});

test('the parameter dialog validates input, clears cancelled values and rejects a changed device', async t => {
  const { $, ui, starts, messages } = await skillLibrary(t, [entry]);
  const run = $('script-list').children[0].children[2];
  const input = () => $('skill-fields').children[0].children[0];
  $('skill-form').reportValidity = () => !!input().value && !input().issue;
  function submit(value) {
    input().value = value;
    input().oninput();
    $('skill-form').onsubmit({ preventDefault() {} });
  }
  run.onclick();
  assert.ok($('skill-dialog').open);
  assert.match($('skill-target').textContent, /Fixture/);
  submit('  ');
  submit('too long');
  assert.equal(starts.length, 0);
  $('skill-cancel').onclick();
  assert.deepEqual($('skill-fields').children, []);
  run.onclick();
  assert.equal(input().value, '');
  ui.selected = 'different';
  submit('books');
  assert.equal(starts.length, 0);
  assert.equal(messages.length, 1);
  ui.selected = 'phone';
  run.onclick();
  submit('猫咪');
  assert.deepEqual(starts, [['phone', 'script', {
    skillId: entry.id, skillVersion: entry.version, title: entry.title, skillArgs: { query: '猫咪' },
  }]]);
  assert.equal($('skill-dialog').open, false);
});
