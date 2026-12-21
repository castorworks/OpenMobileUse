import assert from 'node:assert/strict';
import test from 'node:test';
import { bindComposer } from '../../desktop/renderer/chat/composer.mjs';
import { createStatus } from '../../desktop/renderer/components/status.mjs';
import { createGuides } from '../../desktop/renderer/guides/library.mjs';
import { createRecorder } from '../../desktop/renderer/guides/recorder.mjs';
import { createSession } from '../../desktop/renderer/state.mjs';

const markdown = '---\nname: Search\ndescription: Find a contact\n---\nConsult the current screen.';
const guide = { id: 'guide-id', version: 2, name: 'Search', description: 'Find a contact', keywords: [],
  platforms: ['android'], markdown };

function workbench(t, methods = {}) {
  function node() {
    return {
      children: [], dataset: {}, value: '', append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      setAttribute() {}, toggleAttribute() {}, focus() {},
      querySelectorAll(selector) {
        const matches = this.className?.split(' ').includes(selector.slice(1)) ? [this] : [];
        return matches.concat(this.children.flatMap(item => item.querySelectorAll(selector)));
      },
      showModal() { this.open = true; }, close() { this.open = false; },
    };
  }
  globalThis.document = { createElement: node };
  globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
  t.after(() => { delete globalThis.document; delete globalThis.Option; });
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  const ui = createSession({ listGuides: async () => [guide], ...methods }, $);
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', platform: 'android', model: 'Pixel', available: true }];
  ui.model = { connectionStatus: 'online' };
  const switchMode = value => { ui.workspaceMode = value; ui.recorder.sync(); };
  ui.recorder = createRecorder(ui, { switchMode });
  t.after(ui.recorder.reset);
  ui.guides = createGuides(ui, { switchMode, status: createStatus(ui) });
  bindComposer(ui, { history: { drawChat() {} }, busy: (_id, work) => work(ui.state()) });
  switchMode('guide');
  const submit = () => $('guide-form').onsubmit({ preventDefault() {} });
  return { ui, $, submit, switchMode };
}

test('finishing a demonstration drafts guidance, retains failed input for retry and waits for review', async t => {
  const learned = [], saved = [];
  const { ui, $, submit } = workbench(t, {
    learnGuide: async input => {
      learned.push(input);
      if (learned.length === 1) throw Error('GUIDE_LEARNING_FAILED');
      return { markdown };
    },
    saveGuide: async input => { saved.push(input); return guide; },
  });
  $('record-guide').onclick();
  $('guide-goal').value = 'Find a contact';
  await submit();
  assert.ok(ui.recorder.recording('phone'));
  assert.ok($('guide-panel').hidden);
  ui.recorder.startNative('phone').confirm({ action: 'tap', x: 0.4, y: 0.3 });
  await $('rec-finish').onclick();
  assert.match($('guide-status').textContent, /GUIDE_LEARNING_FAILED/);
  assert.match($('guide-status').textContent, /Keep this window open/);
  assert.equal(ui.recorder.active, false);
  assert.equal(learned[0].goal, 'Find a contact');
  assert.equal(learned[0].recording.steps.length, 1);
  assert.equal(learned[0].recording.platform, 'android');
  $('guide-hide').onclick();
  $('guide-resume').onclick();
  await submit();
  assert.deepEqual(learned[1], learned[0]);
  assert.equal($('guide-markdown').value, markdown);
  assert.equal(saved.length, 0);
  $('guide-markdown').value += ' Stop at the chat page.';
  await submit();
  assert.deepEqual(saved, [{ markdown: markdown + ' Stop at the chat page.' }]);
  assert.equal(ui.guides.pending, false);
});

test('chat only receives a versioned skill reference on send and an explicit removal keeps the draft', async t => {
  const requests = [];
  const { $, ui } = workbench(t, { start: async (...args) => requests.push(args) });
  await ui.guides.refresh();
  const attach = $('guide-list').querySelectorAll('.guide-attach')[0];
  ui.state().draft = 'Find Alex';
  attach.onclick();
  assert.equal(ui.workspaceMode, 'chat');
  $('guide-chip').onclick();
  assert.equal(ui.state().guideRef, undefined);
  assert.equal(ui.state().draft, 'Find Alex');
  attach.onclick();
  assert.equal(requests.length, 0);
  await $('start').onclick();
  assert.deepEqual(requests, [['phone', 'chat', { message: 'Find Alex', chatId: undefined, revision: undefined,
    guideRef: { id: guide.id, version: guide.version } }]]);
  assert.equal(ui.state().guideRef, undefined);
});

test('learning from chat only submits a goal and conversation ID', async t => {
  const requests = [];
  const { ui, $, submit } = workbench(t, {
    learnGuide: async input => { requests.push(input); return { markdown }; },
  });
  ui.state().chat = { recordingId: 'recording', id: 'chat', title: 'Find a contact', stepCount: 1 };
  $('learn-chat').onclick();
  await submit();
  assert.deepEqual(requests[0], { goal: 'Find a contact', conversationId: 'chat' });
  assert.equal(requests.length, 1);
});

test('imported skills wait for review, exporting preserves edits and deletion requires confirmation', async t => {
  const saved = [], exported = [], deleted = [];
  const { ui, $, submit } = workbench(t, {
    importGuide: async () => ({ markdown }),
    getGuide: async ({ id }) => { assert.equal(id, guide.id); return guide; },
    exportGuide: async input => { exported.push(input); return true; },
    saveGuide: async input => { saved.push(input); return guide; },
    deleteGuide: async input => { deleted.push(input); return { deleted: true }; },
  });
  await $('import-guide').onclick();
  assert.equal($('guide-markdown').value, markdown);
  assert.equal(saved.length, 0);
  await submit();
  assert.deepEqual(saved, [{ markdown }]);

  const edit = () => $('guide-list').querySelectorAll('.outline')[0].onclick();
  await edit();
  const revised = markdown + ' Confirm the result.';
  $('guide-markdown').value = revised;
  await $('guide-export').onclick();
  assert.deepEqual(exported, [{ markdown: revised }]);
  assert.equal(saved.length, 1);
  await submit();
  const ref = { id: guide.id, version: guide.version };
  assert.deepEqual(saved[1], { ...ref, markdown: revised });
  ui.state().guideRef = ref;
  await edit();
  $('guide-delete').onclick();
  $('guide-delete-cancel').onclick();
  assert.equal(deleted.length, 0);
  $('guide-delete').onclick();
  await $('guide-delete-confirm').onclick();
  assert.deepEqual(deleted, [ref]);
  assert.equal(ui.state().guideRef, undefined);
});

test('a service switch invalidates pending skill drafts and prevents a late result from reopening them', async t => {
  const reply = Promise.withResolvers();
  const { ui, $ } = workbench(t, { learnGuide: () => reply.promise });
  const pending = ui.guides.learn({ platform: 'android', steps: [{ action: 'goHome' }] }, 'Return home');
  ui.guides.reset();
  reply.resolve({ markdown });
  await pending;
  assert.equal(ui.guides.pending, false);
  assert.equal($('guide-markdown').value, '');
  assert.equal($('guide-dialog').open, false);
});
