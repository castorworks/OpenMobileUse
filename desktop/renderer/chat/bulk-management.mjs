import { counted, describe, displayLanguage, t } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { chatIsBusy } from '../state.mjs';

export const chatTitle = (chat) => chat.title || t('untitledChat');

export function createBulkManagement(ui, { loadMoreChats, confirmDelete, message }) {
  const { $, state } = ui;
  const dialog = $('chat-manage-dialog');
  const search = $('chat-manage-search');
  const selectAll = $('chat-manage-all');
  const list = $('chat-manage-list');
  let management;

  function syncSelection() {
    const { selected, visible, s } = management;
    let eligible = 0, checked = 0;
    for (const { row, input } of visible) {
      input.checked = selected.has(row.id);
      if (input.disabled) continue;
      eligible++;
      if (input.checked) checked++;
    }
    selectAll.disabled = !eligible;
    selectAll.checked = eligible > 0 && checked === eligible;
    selectAll.indeterminate = checked > 0 && checked < eligible;
    const count = $('chat-manage-count');
    const label = t('selectedChats', { count: selected.size });
    if (count.textContent !== label) count.textContent = label;
    $('chat-manage-clear').disabled = !selected.size;
    $('chat-manage-delete').disabled = !selected.size || s.chatAction;
  }

  function draw() {
    if (!dialog.open || !management) return;
    const { id, s, selected } = management;
    if (ui.selected !== id || ui.states.get(id) !== s) {
      dialog.close();
      return;
    }
    const query = search.value.trim().toLocaleLowerCase();
    const rows = s.chats.map(chat => ({
      id: chat.id, title: chatTitle(chat), updated: chat.updatedAt || chat.updated, busy: chatIsBusy(s, chat),
    }));
    for (const row of rows) {
      if (row.busy) selected.delete(row.id);
      else if (selected.has(row.id)) selected.set(row.id, row);
    }
    if (s.active?.chatId) selected.delete(s.active.chatId);
    const matches = rows.filter(row => row.title.toLocaleLowerCase().includes(query));
    const busyText = t('chatDeletionUnavailable');
    const rendered = JSON.stringify([matches, displayLanguage]);
    if (management.rendered !== rendered) {
      management.rendered = rendered;
      management.visible = [];
      const formatDate = new Intl.DateTimeFormat(displayLanguage, { dateStyle: 'medium', timeStyle: 'short' });
      list.replaceChildren(...matches.map(row => {
        const item = element('li', undefined, 'chat-manage-row');
        const label = element('label', undefined, 'chat-manage-option');
        const input = element('input');
        input.type = 'checkbox';
        input.value = row.id;
        input.disabled = row.busy;
        input.onchange = () => {
          if (input.checked) selected.set(row.id, row);
          else selected.delete(row.id);
          syncSelection();
        };
        management.visible.push({ row, input });
        label.append(input, element('span', row.title, 'chat-manage-name'));
        if (row.busy) label.append(element('span', busyText, 'chat-manage-active'));
        const date = new Date(row.updated);
        if (!Number.isNaN(date.getTime())) {
          const time = element('time', formatDate.format(date), 'chat-manage-date');
          time.dateTime = row.updated;
          label.append(time);
        }
        item.append(label);
        return item;
      }));
    }
    list.hidden = matches.length === 0;
    const empty = $('chat-manage-empty');
    empty.hidden = !!matches.length || s.loadingChats;
    empty.textContent = t(query ? 'noMatchingChats' : 'noHistoryChats');
    $('chat-manage-more').hidden = !s.chatCursor;
    $('chat-manage-more').disabled = s.loadingChats || s.chatAction;
    syncSelection();
  }

  $('manage-chats').onclick = () => {
    const id = ui.selected, s = state();
    if (!id || s.chatAction || s.loadingChats || dialog.open) return;
    management = { id, s, selected: new Map(), visible: [] };
    search.value = s.chatQuery;
    list.scrollTop = 0;
    $('chat-manage-feedback').textContent = '';
    dialog.showModal();
    draw();
    search.focus();
  };
  search.oninput = draw;
  $('chat-manage-more').onclick = () => loadMoreChats();
  $('chat-manage-close').onclick = () => dialog.close();
  dialog.onclose = () => {
    if (!dialog.open) management = undefined;
  };
  selectAll.onchange = () => {
    const { selected, visible } = management;
    for (const { row, input } of visible) {
      if (input.disabled) continue;
      if (selectAll.checked) selected.set(row.id, row);
      else selected.delete(row.id);
    }
    syncSelection();
  };
  $('chat-manage-clear').onclick = () => {
    management.selected.clear();
    syncSelection();
  };
  $('chat-manage-delete').onclick = () => {
    const { id, s, selected } = management;
    if (!selected.size || s.chatAction) return;
    confirmDelete(id, s, [...selected.values()], (deleted, failures) => {
      for (const chatId of deleted) selected.delete(chatId);
      const result = failures.length
        ? t('deleteChatsResult', { deleted: deleted.size, failed: failures.length })
        : counted('deletedChats', deleted.size);
      const feedback = $('chat-manage-feedback');
      feedback.textContent = [result, ...failures.map(({ chat, reason }) =>
        t('chatDeletionIssue', { title: chatTitle(chat), reason: describe(reason) }))].join('\n');
    });
  };

  function showError(id, error) {
    if (dialog.open && management?.id === id) $('chat-manage-feedback').textContent = describe(error);
    else message(id, () => describe(error));
  }

  return { draw, showError };
}
