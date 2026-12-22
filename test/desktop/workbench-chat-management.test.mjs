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

function chatDetail(row) {
  return { ...row, turns: [], nextCursor: undefined, recordingId: undefined, revision: 'rev-' + row.id };
}

function historyFixture(t, api) {
  const elements = new Map();
  const node = (tag = '') => ({
    tagName: tag.toUpperCase(), dataset: {}, value: '', textContent: '', children: [], hidden: false,
    disabled: false, checked: false, open: false, scrollHeight: 0, clientHeight: 0, scrollTop: 0,
    append(...nodes) { this.children.push(...nodes); },
    prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {}, replaceWith() {}, focus() {}, setAttribute() {}, select() {},
    querySelectorAll() { return []; },
    showModal() { this.open = true; },
    close() {
      if (!this.open) return;
      this.open = false;
      queueMicrotask(() => this.onclose?.());
    },
  });
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  const globals = {
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
    document: { createElement: node },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  const messages = [];
  const ui = createSession(api, $);
  ui.selected = 'phone';
  ui.devices = [{ id: 'phone', available: true, model: 'Fixture', platform: 'android' }];
  ui.model = { connectionStatus: 'online' };
  const history = createHistory(ui, { message: (id, detail) => messages.push([id, detail()]) });
  bindComposer(ui, { history, busy: (_id, work) => work(), showModel() {} });
  return { $, history, s: ui.state(), messages };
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
      return chatDetail(row);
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
  const { $, history, s, messages } = historyFixture(t, api);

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

function batchControls($) {
  function search(value) {
    const input = $('chat-manage-search');
    input.value = value;
    input.oninput({ currentTarget: input, target: input });
  }

  function check(input) {
    input.checked = true;
    input.onchange({ currentTarget: input, target: input });
  }

  function rows() {
    return $('chat-manage-list').children.map(row => row.children[0].children[0]);
  }

  return { search, check, rows };
}

test('Bulk chat deletion keeps selections across filters and pages and retries only failed conversations', async t => {
  const rowsById = new Map([
    ['a', chatRow('a', 'Alpha', 2)],
    ['b', chatRow('b', 'Beta', 1)],
    ['busy', { ...chatRow('busy', 'Running chat', 0), activeRunId: 'run' }],
    ['c', chatRow('c', 'Gamma', 3)],
  ]);
  const deleteCalls = [];
  let failBeta = true;
  const { $, history, s } = historyFixture(t, {
    async library(id, cursor) {
      assert.equal(id, 'phone');
      const items = [...rowsById.values()];
      return cursor ? { items: items.filter(row => row.id === 'c') }
        : { items: items.filter(row => row.id !== 'c'), nextCursor: rowsById.has('c') ? 'page-2' : undefined };
    },
    async conversation(id, chatId) {
      assert.equal(id, 'phone');
      return chatDetail(rowsById.get(chatId));
    },
    async deleteConversation(id, chatId) {
      deleteCalls.push([id, chatId]);
      if (chatId === 'b' && failBeta) throw Error('PRECONDITION_FAILED');
      rowsById.delete(chatId);
      if (chatId === 'c') throw Error('CONVERSATION_NOT_FOUND');
      return { id: chatId };
    },
  });
  const { search, check, rows } = batchControls($);
  const checkedIds = () => rows().filter(input => input.checked).map(input => input.value);
  const submit = () => $('chat-delete-form').onsubmit({ preventDefault() {} });

  await history.refreshLibrary('phone', 'b');
  s.draft = 'Keep this draft';
  await $('manage-chats').onclick();
  assert.equal($('chat-manage-dialog').open, true);
  assert.equal($('chat-manage-delete').disabled, true);
  assert.deepEqual(rows().map(input => input.value), ['a', 'b', 'busy']);
  assert.equal(rows().find(input => input.value === 'busy').disabled, true);

  search('alpha');
  assert.deepEqual(rows().map(input => input.value), ['a']);
  check($('chat-manage-all'));
  search('does not match');
  assert.equal($('chat-manage-empty').hidden, false);
  assert.match($('chat-manage-count').textContent, /\b1\b/);
  search('');
  assert.deepEqual(checkedIds(), ['a']);
  assert.equal($('chat-manage-all').indeterminate, true);
  check(rows().find(input => input.value === 'b'));
  await $('chat-manage-more').onclick();
  assert.deepEqual(checkedIds(), ['a', 'b']);
  check($('chat-manage-all'));
  assert.deepEqual(checkedIds(), ['a', 'b', 'c']);

  $('chat-manage-clear').onclick();
  assert.deepEqual(checkedIds(), []);
  assert.equal($('chat-manage-delete').disabled, true);
  check($('chat-manage-all'));
  $('chat-manage-delete').onclick();
  assert.equal($('chat-delete-dialog').open, true);
  assert.match($('chat-delete-message').textContent, /\b3\b/);
  $('chat-delete-cancel').onclick();
  assert.deepEqual(deleteCalls, []);
  assert.deepEqual(checkedIds(), ['a', 'b', 'c']);

  $('chat-manage-delete').onclick();
  await submit();
  assert.deepEqual(deleteCalls.toSorted(), [['phone', 'a'], ['phone', 'b'], ['phone', 'c']]);
  assert.equal($('chat-delete-dialog').open, false);
  assert.equal($('chat-manage-dialog').open, true);
  assert.match($('chat-manage-feedback').textContent, /\b2\b/);
  assert.match($('chat-manage-feedback').textContent, /\b1\b/);
  assert.match($('chat-manage-feedback').textContent, /Beta.*PRECONDITION_FAILED/);
  assert.deepEqual(checkedIds(), ['b']);
  assert.deepEqual(s.chats.map(chat => chat.id), ['b', 'busy']);
  assert.equal(s.chat.id, 'b');
  assert.equal(s.draft, 'Keep this draft');

  failBeta = false;
  $('chat-manage-delete').onclick();
  await submit();
  assert.deepEqual(deleteCalls.slice(3), [['phone', 'b']]);
  assert.deepEqual(s.chats.map(chat => chat.id), ['busy']);
  assert.equal(s.chat, null);
  assert.equal(s.draft, '');
  assert.equal($('chats').value, '');
});

test('A conversation library refresh in flight cannot bring back a deleted chat', async t => {
  const a = chatRow('a', 'Alpha', 2);
  const stale = Promise.withResolvers();
  const enteredDelete = Promise.withResolvers();
  const releaseDelete = Promise.withResolvers();
  let reads = 0;
  let deleted = false;
  const { $, history, s } = historyFixture(t, {
    async library() {
      if (++reads === 2) return stale.promise;
      return { items: deleted ? [] : [a] };
    },
    async conversation() {
      if (deleted) throw Error('CONVERSATION_NOT_FOUND');
      return chatDetail(a);
    },
    async deleteConversation() {
      enteredDelete.resolve();
      await releaseDelete.promise;
      deleted = true;
      return { id: 'a' };
    },
  });

  await history.refreshLibrary('phone', 'a');
  await $('manage-chats').onclick();
  batchControls($).check($('chat-manage-all'));
  $('chat-manage-delete').onclick();
  const deletion = $('chat-delete-form').onsubmit({ preventDefault() {} });
  await enteredDelete.promise;
  const refresh = history.refreshLibrary('phone', 'a');
  releaseDelete.resolve();
  await deletion;
  stale.resolve({ items: [a] });
  await refresh;

  assert.deepEqual(s.chats, []);
  assert.equal(s.chat, null);
  assert.equal(s.loadingChats, false);
  assert.equal(s.loadingChat, false);
  assert.deepEqual($('chats').children.map(option => option.value), ['']);
});

test('Starting a new chat during history pagination leaves history management accessible', async t => {
  const a = chatRow('a', 'Alpha', 2);
  const olderPage = Promise.withResolvers();
  const { $, history, s } = historyFixture(t, {
    async library(_id, cursor) {
      return cursor ? olderPage.promise : { items: [a], nextCursor: 'page-2' };
    },
    async conversation() { return chatDetail(a); },
  });

  await history.refreshLibrary('phone', 'a');
  const loading = $('more-chats').onclick();
  assert.equal($('manage-chats').disabled, true);
  assert.equal($('new-chat').disabled, false);
  $('new-chat').onclick();
  olderPage.resolve({ items: [chatRow('b', 'Beta', 1)] });
  await loading;

  assert.equal(s.chat, null);
  assert.equal(s.loadingChats, false);
  assert.deepEqual(s.chats, [a]);
  assert.equal($('manage-chats').disabled, false);
  $('manage-chats').onclick();
  assert.equal($('chat-manage-dialog').open, true);
});
