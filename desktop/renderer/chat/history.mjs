import { t, counted, runTitle, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { chatIsBusy, runActive } from '../state.mjs';
import { updateTurn } from './timeline.mjs';
import { awaitingReply } from './continuation.mjs';
import { chatTitle, createBulkManagement } from './bulk-management.mjs';

const overview = ({ turns, nextCursor, recordingId, revision, ...row }) => row;
const pageRows = (page) => (Array.isArray(page) ? page : page.items);
const nextPage = (page) => (Array.isArray(page) ? undefined : page.nextCursor);
const conversationMissing = (code) => /^(?:UNKNOWN_CONVERSATION|CONVERSATION_NOT_FOUND)\b/.test(code);
const connectionInterrupted = new Set(['CANCELLED', 'API_UNREACHABLE', 'API_TIMEOUT']);

export function createHistory(ui, { message }) {
  const { $, api, state } = ui;
  const management = createBulkManagement(ui, { loadMoreChats, confirmDelete, message });
  const pendingReads = new WeakMap();
  const deleteDialog = $('chat-delete-dialog');
  let deletion;

  async function readRequested(id, chatId) {
    try {
      return await api.conversation(id, chatId);
    } catch (error) {
      if (conversationMissing(error.message)) return null;
      throw error;
    }
  }

  async function refreshLibrary(id, requested) {
    const s = state(id),
      version = ++s.libraryVersion;
    const removed = new Set();
    pendingReads.set(s, removed);
    s.loadingChat = true;
    s.loadingChats = true;
    if (id === ui.selected) renderButtons(ui);
    try {
      const page = await api.library(id);
      const chats = [...pageRows(page)];
      let chat = null;
      if (requested) {
        chat = await readRequested(id, requested);
        if (chat && !chats.some((c) => c.id === chat.id)) chats.unshift(overview(chat));
      }
      if (version !== s.libraryVersion || ui.states.get(id) !== s) return;
      s.chats = chats.filter(c => !removed.has(c.id));
      s.chatCursor = nextPage(page);
      s.chat = chat && !removed.has(chat.id) ? chat : null;
      if (s.chat?.turns.some((turn) => s.lastChatRun && turn.runId === s.lastChatRun.id))
        s.lastChatRun = null;
    } catch (e) {
      if (version === s.libraryVersion && ui.states.get(id) === s) message(id, () => describe(e.message));
    } finally {
      if (pendingReads.get(s) === removed) {
        pendingReads.delete(s);
        s.loadingChat = false;
        s.loadingChats = false;
        if (id === ui.selected && ui.states.get(id) === s) {
          drawChat();
          renderButtons(ui);
        }
      }
    }
  }

  async function loadMoreChats() {
    const id = ui.selected, s = state();
    if (!s.chatCursor || s.loadingChats) return;
    const version = s.libraryVersion;
    const removed = new Set();
    pendingReads.set(s, removed);
    s.loadingChats = true;
    management.draw();
    renderButtons(ui);
    try {
      const page = await api.library(id, s.chatCursor);
      if (version !== s.libraryVersion || ui.states.get(id) !== s) return;
      const existing = new Set(s.chats.map((c) => c.id));
      s.chats = [...s.chats, ...pageRows(page).filter((c) => !existing.has(c.id) && !removed.has(c.id))];
      s.chatCursor = nextPage(page);
    } catch (error) {
      if (version === s.libraryVersion && ui.states.get(id) === s) management.showError(id, error.message);
    } finally {
      if (pendingReads.get(s) === removed) {
        pendingReads.delete(s);
        s.loadingChats = false;
        if (ui.selected === id && ui.states.get(id) === s) {
          drawChat();
          renderButtons(ui);
        }
      }
    }
  }

  function selectedChat() {
    const s = state(), chat = s.chat;
    if (!chat || s.chatAction || chatIsBusy(s, chat)) return;
    return { s, chat };
  }

  function openRename() {
    const id = ui.selected, target = selectedChat();
    if (!id || !target) return;
    const dialog = $('chat-rename-dialog');
    dialog.dataset.device = id;
    dialog.dataset.chatId = target.chat.id;
    $('chat-rename-name').value = target.chat.title || '';
    $('chat-rename-error').textContent = '';
    if (!dialog.open) dialog.showModal();
    $('chat-rename-name').focus();
  }

  async function submitRename() {
    const dialog = $('chat-rename-dialog');
    const id = dialog.dataset.device, chatId = dialog.dataset.chatId;
    const input = $('chat-rename-name');
    const title = typeof input.value === 'string' ? input.value.trim() : '';
    if (!title || title.length > 100) {
      $('chat-rename-error').textContent = describe('INVALID_TITLE');
      input.focus();
      return;
    }
    if (!id || !chatId) return dialog.close();
    const s = state(id);
    if (s.chatAction) return;
    s.chatAction = true;
    if (ui.selected === id) renderButtons(ui);
    try {
      const updated = await api.renameConversation(id, chatId, title);
      s.chats = s.chats.map((c) => (c.id === chatId ? { ...c, ...updated } : c));
      if (s.chat?.id === chatId) s.chat = { ...s.chat, ...updated };
      dialog.close();
      if (ui.selected === id) {
        drawChat();
        renderButtons(ui);
      }
    } catch (error) {
      $('chat-rename-error').textContent = describe(error.message);
    } finally {
      s.chatAction = false;
      if (ui.selected === id) renderButtons(ui);
    }
  }

  function openDelete() {
    const id = ui.selected, target = selectedChat();
    if (!id || !target) return;
    confirmDelete(id, target.s, [target.chat]);
  }

  function confirmDelete(id, s, chats, complete) {
    if (deleteDialog.open) return;
    deletion = { id, s, chats, complete };
    const title = complete ? 'deleteChatsTitle' : 'deleteChatTitle';
    $('chat-delete-title').setAttribute('data-i18n', title);
    $('chat-delete-title').textContent = t(title);
    $('chat-delete-message').textContent = complete
      ? counted('deleteChatsConfirm', chats.length)
      : t('deleteChatConfirm', { title: chatTitle(chats[0]) });
    $('chat-delete-error').textContent = '';
    deleteDialog.showModal();
    $('chat-delete-cancel').focus?.();
  }

  async function submitDelete() {
    if (!deletion || !deleteDialog.open) return;
    const { id, s, chats, complete } = deletion;
    if (ui.states.get(id) !== s) return deleteDialog.close();
    if (s.chatAction) return;
    s.chatAction = true;
    $('chat-delete-submit').disabled = true;
    $('chat-delete-cancel').disabled = true;
    $('chat-delete-error').textContent = '';
    if (ui.selected === id) renderButtons(ui);
    const deleted = new Set(), failures = [];
    try {
      // Use the same device, revision and running-task checks as single deletion.
      for (const [index, chat] of chats.entries()) {
        if (ui.states.get(id) !== s) return deleteDialog.close();
        if (complete) $('chat-delete-message').textContent = t('deleteChatsProgress', {
          done: deleted.size + failures.length, total: chats.length,
        });
        try {
          const current = s.chats.find(c => c.id === chat.id) ?? chat;
          if (chatIsBusy(s, current)) throw Error('CONVERSATION_BUSY');
          await api.deleteConversation(id, chat.id);
        } catch (error) {
          const reason = error.message;
          if (!complete || !conversationMissing(reason)) {
            failures.push({ chat, reason });
            if (connectionInterrupted.has(reason)) {
              for (const pending of chats.slice(index + 1)) failures.push({ chat: pending, reason });
              break;
            }
            continue;
          }
        }
        deleted.add(chat.id);
        removeChat(s, chat.id);
      }
      if (complete || !failures.length) deleteDialog.close();
      else $('chat-delete-error').textContent = describe(failures[0].reason);
    } finally {
      s.chatAction = false;
      $('chat-delete-submit').disabled = false;
      $('chat-delete-cancel').disabled = false;
      if (ui.states.get(id) === s && ui.selected === id) {
        complete?.(deleted, failures);
        drawChat();
        renderButtons(ui);
      }
    }
  }

  function removeChat(s, id) {
    // A page or transcript requested before deletion can arrive after it.
    pendingReads.get(s)?.add(id);
    s.chats = s.chats.filter(chat => chat.id !== id);
    if (s.lastChatRun?.chatId === id) s.lastChatRun = null;
    if (s.chat?.id !== id) return;
    s.chat = null;
    s.draft = '';
    s.guideRef = undefined;
    s.lastChatRun = null;
    s.recordManual = false;
  }

  async function loadTurnDetails(id, chat, turn) {
    if (turn.loadingDetails || turn.events || !turn.runId) return;
    turn.loadingDetails = true;
    const redraw = () => {
      if (ui.selected === id && state(id).chat === chat && ui.workspaceMode === 'chat') drawChat();
    };
    redraw();
    try {
      const details = await api.runDetails(id, turn.runId);
      // The turn summary survives run cleanup. Only legacy servers lack status.
      if (turn.status === 'unknown' && details.status) turn.status = details.status;
      turn.reason ??= details.reason;
      turn.guideRef ??= details.result?.guideRef;
      turn.events = details.events;
      turn.historyError = details.historyError || details.cleanupError;
    } catch (error) {
      turn.historyError = error.message;
    } finally {
      turn.loadingDetails = false;
      redraw();
    }
  }
  async function loadOlderTurns() {
    const id = ui.selected, s = state(), chat = s.chat;
    if (!chat?.nextCursor || chat.loadingPage) return;
    chat.loadingPage = true;
    $('older-turns').disabled = true;
    try {
      const page = await api.conversation(id, chat.id, chat.nextCursor);
      if (s.chat !== chat) return;
      if (page.revision !== chat.revision) {
        await refreshLibrary(id, chat.id);
        return;
      }
      const existing = new Set(chat.turns.map(turn => turn.turn));
      const earlier = page.turns.filter(turn => !existing.has(turn.turn));
      chat.turns.unshift(...earlier);
      chat.nextCursor = page.nextCursor;
      if (ui.selected === id && ui.workspaceMode === 'chat') {
        const stream = $('chat-stream');
        const distance = stream.scrollHeight - stream.scrollTop;
        // Preserve already-expanded rows and the user's reading position.
        $('transcript').prepend(...earlier.map(turn => {
          const row = element('article', undefined, 'chat-turn');
          row.dataset.key = turn.runId;
          return row;
        }));
        drawChat();
        stream.scrollTop = stream.scrollHeight - distance;
      }
    } catch (error) {
      if (s.chat === chat) message(id, () => describe(error.message));
    } finally {
      chat.loadingPage = false;
      if (ui.selected === id && s.chat === chat) $('older-turns').disabled = false;
    }
  }
  function drawChat() {
    const s = state();
    const chat = s.chat;
    management.draw();
    $('older-turns').hidden = !chat?.nextCursor;
    $('older-turns').disabled = !!chat?.loadingPage;
    const query = (s.chatQuery || '').trim().toLocaleLowerCase();
    const listed = s.chats.filter((c) => !query || chatTitle(c).toLocaleLowerCase().includes(query));
    if (chat && !listed.some((c) => c.id === chat.id)) listed.unshift(chat);
    $('chats').replaceChildren(
      new Option(t('newChat'), ''),
      ...listed.map((c) => new Option(chatTitle(c) + ' · ' + counted('stepCount', c.stepCount || 0), c.id)),
    );
    $('chats').value = chat?.id || '';
    if ($('chat-search').value !== (s.chatQuery || '')) $('chat-search').value = s.chatQuery || '';
    $('more-chats').hidden = !s.chatCursor;
    if ($('prompt').value !== s.draft) $('prompt').value = s.draft;
    $('guide-chip').hidden = !s.guideRef;
    $('guide-chip').textContent = s.guideRef ? t('guideAttached', s.guideRef) + ' ×' : '';
    const run = s.active?.mode === 'chat' ? s.active : s.lastChatRun;
    const turns = [...(chat?.turns || [])];
    if (run && (!chat || chat.id === run.chatId)) {
      const overlay = {
        runId: run.id,
        user: run.automatic ? t('automaticContinuation', { count: run.automatic }) : run.user || runTitle(run),
        events: run.events,
        started: run.started,
        ended: run.ended,
        activity: run.activity,
        status: run.status,
        reason: run.reason,
        assistant: run.result?.answer,
        guideRef: run.result?.guideRef,
        replyRequested: run.result?.replyRequested,
        historyError: run.historyError || run.cleanupError,
      };
      const index = turns.findIndex((t) => t.runId === run.id);
      if (index < 0) turns.push(overlay);
      else turns[index] = { ...turns[index], ...overlay };
    }
    const stream = $('chat-stream'),
      transcript = $('transcript');
    const chatKey = ui.selected + '/' + (chat?.id || run?.chatId || '');
    const changed = stream.dataset.chat !== chatKey;
    const follow = changed || stream.scrollHeight - stream.clientHeight - stream.scrollTop < 40;
    if (changed) transcript.replaceChildren();
    stream.dataset.chat = chatKey;
    for (const [i, saved] of turns.entries()) {
      const turn =
        runActive(saved) && (!s.active || saved.runId !== s.active.id)
          ? { ...saved, status: 'interrupted' }
          : saved;
      const key = turn.runId || String(i);
      let row = transcript.children[i];
      if (!row || row.dataset.key !== key) {
        const newRow = element('article', undefined, 'chat-turn');
        newRow.dataset.key = key;
        if (row) row.replaceWith(newRow);
        else transcript.append(newRow);
        row = newRow;
      }
      const id = ui.selected;
      const load = chat && saved.runId && !saved.events && !runActive(saved)
        ? () => loadTurnDetails(id, chat, saved) : undefined;
      updateTurn(row, turn, i < turns.length - 1, load);
    }
    while (transcript.children.length > turns.length) transcript.lastChild.remove();
    $('chat-empty').hidden = !!turns.length;
    const last = turns.at(-1);
    $('prompt').placeholder = s.active
      ? t('draftNextMessage')
      : awaitingReply(last)
        ? t('promptReply')
        : last
          ? t('continueChat')
          : t('prompt');
    $('chat-empty-hint').textContent = ui.selected
      ? t('describeTask')
      : t('chooseDeviceToChat');
    if (follow) stream.scrollTop = stream.scrollHeight;
    $('learn-chat').hidden = !chat?.recordingId || !chat.stepCount;
    $('manual-record-label').hidden = !chat?.id || ui.workspaceMode !== 'chat';
    $('manual-record').checked = !!s.recordManual;
  }

  $('chat-search').oninput = () => {
    state().chatQuery = $('chat-search').value || '';
    drawChat();
  };
  $('more-chats').onclick = () => loadMoreChats();
  $('rename-chat').onclick = () => openRename();
  $('delete-chat').onclick = () => openDelete();
  $('chat-rename-cancel').onclick = () => $('chat-rename-dialog').close();
  $('chat-rename-form').onsubmit = (event) => {
    event.preventDefault();
    return submitRename();
  };
  $('chat-delete-cancel').onclick = () => deleteDialog.close();
  deleteDialog.oncancel = (event) => {
    if (deletion?.s.chatAction) event.preventDefault();
  };
  deleteDialog.onclose = () => {
    if (!deleteDialog.open) deletion = undefined;
  };
  $('chat-delete-form').onsubmit = (event) => {
    event.preventDefault();
    return submitDelete();
  };

  return { drawChat, refreshLibrary, loadTurnDetails, loadOlderTurns, loadMoreChats, openRename, openDelete };
}
