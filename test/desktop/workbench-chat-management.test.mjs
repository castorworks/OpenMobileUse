import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../../desktop/renderer/state.mjs';
import { createHistory } from '../../desktop/renderer/chat/history.mjs';
import { bindComposer } from '../../desktop/renderer/chat/composer.mjs';

function chatRow(id, title, stepCount) {
  return {
    id, deviceId: 'phone', title, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
    lastTurn: 1, messageCount: 2, recordedStepCount: stepCount, updated: '2026-01-02T00:00:00Z', stepCount,
  };
}

test('The workbench searches, pages, renames and deletes conversations through the service', async t => {
  const libraryCalls = [], renameCalls = [], deleteCalls = [];
  const pages = {
    '': { items: [chatRow('a', 'Alpha', 2), chatRow('b', 'Beta', 1)], nextCursor: 'page-2' },
    'page-2': { items: [chatRow('c', 'Gamma', 3)], nextCursor: undefined },
  };
  const api = {
    async library(id, cursor) {
      libraryCalls.push([id, cursor]);
      return pages[cursor ?? ''];
    },
    async conversation(id, chatId) {
      const row = [...pages[''].items, ...pages['page-2'].items].find((c) => c.id === chatId);
      return { ...row, turns: [], nextCursor: undefined, recordingId: undefined, revision: 'rev-' + chatId };
    },
    async renameConversation(id, chatId, title) {
      renameCalls.push([id, chatId, title]);
      return { ...chatRow(chatId, title, 2), revision: 'rev-2' };
    },
    async deleteConversation(id, chatId) {
      deleteCalls.push([id, chatId]);
      return { id: chatId };
    },
    async runDetails() { return { events: [] }; },
  };
  const elements = new Map();
  const node = () => ({
    dataset: {}, value: '', textContent: '', children: [], hidden: false, disabled: false, open: false,
    scrollHeight: 0, clientHeight: 0, scrollTop: 0,
    append(...nodes) { this.children.push(...nodes); },
    prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {}, replaceWith() {}, focus() {}, setAttribute() {}, select() {},
    querySelectorAll() { return []; },
    showModal() { this.open = true; },
    close() { this.open = false; },
  });
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  globalThis.Option = class { constructor(text, value) { this.textContent = text; this.value = value; } };
  t.after(() => { delete globalThis.Option; });

  const messages = [];
  const ui = createSession(api, $);
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', available: true, model: 'Fixture', platform: 'android' }];
  ui.model = { connectionStatus: 'online' };
  const history = createHistory(ui, { message: (id, detail) => messages.push([id, detail()]) });
  bindComposer(ui, { history, busy: (_id, work) => work(), showModel() {} });
  const s = ui.state();

  await history.refreshLibrary('phone', 'a');
  assert.deepEqual(libraryCalls, [['phone', undefined]]);
  assert.deepEqual(s.chats.map((c) => c.id), ['a', 'b']);
  assert.equal(s.chat.id, 'a');
  assert.equal(s.chatCursor, 'page-2');
  assert.equal($('more-chats').hidden, false);
  assert.deepEqual($('chats').children.map((o) => o.value), ['', 'a', 'b']);
  assert.equal($('chats').value, 'a');

  await $('more-chats').onclick();
  assert.deepEqual(libraryCalls.at(-1), ['phone', 'page-2']);
  assert.deepEqual(s.chats.map((c) => c.id), ['a', 'b', 'c']);
  assert.equal(s.chatCursor, undefined);
  assert.equal($('more-chats').hidden, true);
  assert.deepEqual($('chats').children.map((o) => o.value), ['', 'a', 'b', 'c']);

  // The current conversation stays selectable while filtering the list.
  $('chat-search').value = 'bet';
  $('chat-search').oninput();
  assert.equal(s.chatQuery, 'bet');
  assert.deepEqual($('chats').children.map((o) => o.value), ['', 'a', 'b']);
  $('chat-search').value = 'zzz';
  $('chat-search').oninput();
  assert.deepEqual($('chats').children.map((o) => o.value), ['', 'a']);
  $('chat-search').value = '';
  $('chat-search').oninput();
  assert.deepEqual($('chats').children.map((o) => o.value), ['', 'a', 'b', 'c']);

  history.openRename();
  assert.equal($('chat-rename-dialog').open, true);
  assert.equal($('chat-rename-name').value, 'Alpha');
  $('chat-rename-name').value = '   ';
  await $('chat-rename-form').onsubmit({ preventDefault() {} });
  assert.match($('chat-rename-error').textContent, /INVALID_TITLE/);
  assert.deepEqual(renameCalls, []);
  $('chat-rename-name').value = '  Renamed  ';
  await $('chat-rename-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(renameCalls, [['phone', 'a', 'Renamed']]);
  assert.equal($('chat-rename-dialog').open, false);
  assert.equal(s.chat.title, 'Renamed');
  assert.equal(s.chat.revision, 'rev-2');
  assert.equal(s.chats.find((c) => c.id === 'a').title, 'Renamed');

  history.openDelete();
  assert.equal($('chat-delete-dialog').open, true);
  assert.match($('chat-delete-message').textContent, /Renamed/);
  await $('chat-delete-form').onsubmit({ preventDefault() {} });
  assert.deepEqual(deleteCalls, [['phone', 'a']]);
  assert.equal($('chat-delete-dialog').open, false);
  assert.deepEqual(s.chats.map((c) => c.id), ['b', 'c']);
  assert.equal(s.chat, null);
  assert.equal($('chats').value, '');
  assert.equal($('transcript').children.length, 0);

  // A conversation with a running task cannot be renamed or deleted.
  s.chats.push(chatRow('d', 'Busy', 0));
  s.chat = { id: 'd', title: 'Busy', revision: 'rev-d', turns: [], activeRunId: 'run-1' };
  history.openRename();
  assert.equal($('chat-rename-dialog').open, false);
  history.openDelete();
  assert.equal($('chat-delete-dialog').open, false);
  assert.equal($('rename-chat').disabled, true);
  assert.equal($('delete-chat').disabled, true);
  assert.deepEqual(messages, []);
});
