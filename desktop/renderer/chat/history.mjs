import { t, counted, runTitle, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { runActive } from '../state.mjs';
import { updateTurn } from './timeline.mjs';
import { awaitingReply } from './continuation.mjs';

const overview = ({ turns, nextCursor, recordingId, revision, ...row }) => row;
const pageRows = (page) => (Array.isArray(page) ? page : page.items);
const nextPage = (page) => (Array.isArray(page) ? undefined : page.nextCursor);

export function createHistory(ui, { message }) {
  const { $, api, state } = ui;

  async function readRequested(id, chatId) {
    try {
      return await api.conversation(id, chatId);
    } catch (error) {
      if (/^(?:UNKNOWN_CONVERSATION|CONVERSATION_NOT_FOUND)/.test(error.message)) return null;
      throw error;
    }
  }

  async function refreshLibrary(id, requested) {
    const s = state(id),
      version = ++s.libraryVersion;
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
      if (version !== s.libraryVersion) return;
      s.chats = chats;
      s.chatCursor = nextPage(page);
      s.chat = chat;
      if (chat?.turns.some((turn) => s.lastChatRun && turn.runId === s.lastChatRun.id))
        s.lastChatRun = null;
      if (id === ui.selected) {
        drawChat();
        renderButtons(ui);
      }
    } catch (e) {
      message(id, () => describe(e.message));
    } finally {
      if (version === s.libraryVersion) {
        s.loadingChat = false;
        s.loadingChats = false;
        if (id === ui.selected) renderButtons(ui);
      }
    }
  }

  async function loadMoreChats() {
    const id = ui.selected, s = state();
    if (!s.chatCursor || s.loadingChats) return;
    const version = s.libraryVersion;
    s.loadingChats = true;
    renderButtons(ui);
    try {
      const page = await api.library(id, s.chatCursor);
      if (version !== s.libraryVersion || s !== state(id)) return;
      const existing = new Set(s.chats.map((c) => c.id));
      s.chats = [...s.chats, ...pageRows(page).filter((c) => !existing.has(c.id))];
      s.chatCursor = nextPage(page);
    } catch (error) {
      if (version === s.libraryVersion && s === state(id)) message(id, () => describe(error.message));
    } finally {
      if (s === state(id) && version === s.libraryVersion) {
        s.loadingChats = false;
        if (ui.selected === id) {
          drawChat();
          renderButtons(ui);
        }
      }
    }
  }

  function selectedChat() {
    const s = state(), chat = s.chat;
    if (!chat || s.chatAction || s.active?.chatId === chat.id || chat.activeRunId) return;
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
    const dialog = $('chat-delete-dialog');
    dialog.dataset.device = id;
    dialog.dataset.chatId = target.chat.id;
    $('chat-delete-message').textContent = t('deleteChatConfirm', { title: target.chat.title || t('untitledChat') });
    $('chat-delete-error').textContent = '';
    if (!dialog.open) dialog.showModal();
    $('chat-delete-cancel').focus?.();
  }

  async function submitDelete() {
    const dialog = $('chat-delete-dialog');
    const id = dialog.dataset.device, chatId = dialog.dataset.chatId;
    if (!id || !chatId) return dialog.close();
    const s = state(id);
    if (s.chatAction) return;
    s.chatAction = true;
    if (ui.selected === id) renderButtons(ui);
    try {
      await api.deleteConversation(id, chatId);
      dialog.close();
      s.chats = s.chats.filter((c) => c.id !== chatId);
      if (s.chat?.id === chatId) {
        s.chat = null;
        s.draft = '';
        s.guideRef = undefined;
        s.lastChatRun = null;
        s.recordManual = false;
      }
      if (ui.selected === id) {
        drawChat();
        renderButtons(ui);
      }
    } catch (error) {
      $('chat-delete-error').textContent = describe(error.message);
    } finally {
      s.chatAction = false;
      if (ui.selected === id) renderButtons(ui);
    }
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
    $('older-turns').hidden = !chat?.nextCursor;
    $('older-turns').disabled = !!chat?.loadingPage;
    const query = (s.chatQuery || '').trim().toLocaleLowerCase();
    const title = (c) => c.title || t('untitledChat');
    const listed = s.chats.filter((c) => !query || title(c).toLocaleLowerCase().includes(query));
    if (chat && !listed.some((c) => c.id === chat.id)) listed.unshift(chat);
    $('chats').replaceChildren(
      new Option(t('newChat'), ''),
      ...listed.map((c) => new Option(title(c) + ' · ' + counted('stepCount', c.stepCount || 0), c.id)),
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
  $('chat-delete-cancel').onclick = () => $('chat-delete-dialog').close();
  $('chat-delete-form').onsubmit = (event) => {
    event.preventDefault();
    return submitDelete();
  };

  return { drawChat, refreshLibrary, loadTurnDetails, loadOlderTurns, loadMoreChats, openRename, openDelete };
}
