import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';
import { createLibrary } from '../../desktop/renderer/scripts/library.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const entry = {
  id: 'demo.search', version: 3, title: 'Search', platforms: ['android'],
  parameters: { query: { type: 'string', maxLength: 6 } },
};

test('desktop accepts required skill text before submission and keeps arguments out of titles', async t => {
  const requests = [];
  const api = new ApiClient({ token: 'test', fetch: async url => {
    if (url.pathname === '/api/scripts') return Response.json({ items: [] });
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
  const [item] = await workbench.scripts(false, true);
  assert.deepEqual(item, { ...entry, source: 'skill' });
  const choice = { skillId: item.id, skillVersion: item.version, title: item.title };
  await assert.rejects(workbench.start('phone', 'script', { ...choice, skillArgs: { query: 1 } }), /INVALID_SKILL_ARGUMENTS/);
  const skillArgs = { query: 'books' };
  await workbench.start('phone', 'script', { ...choice, skillArgs });
  assert.deepEqual(requests, [{ deviceId: 'phone', kind: 'script', preview: true,
    input: { skillId: item.id, skillVersion: item.version, skillArgs } }]);
});

test('the parameter dialog validates input, clears cancelled values and rejects a changed device', async t => {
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
  const ui = createSession({
    scripts: async () => [{ ...entry, source: 'skill' }], start: (...args) => starts.push(args),
  }, $);
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', available: true, model: 'Fixture', platform: 'android' }];
  ui.workspaceMode = 'script';
  const library = createLibrary(ui, {
    busy: (_id, work) => work(), setJournal() {},
    status: { feedback: (...args) => messages.push(args) },
  });
  await library.refreshScripts();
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
