import { t, counted, runTitle, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { runActive } from '../state.mjs';
import { updateTurn } from './timeline.mjs';
import { awaitingReply } from './continuation.mjs';

export function createHistory(ui, { message }) {
  const { $, api, state } = ui;

  async function refreshLibrary(id, requested) {
    const s = state(id),
      version = ++s.libraryVersion;
    s.loadingChat = true;
    if (id === ui.selected) renderButtons(ui);
    try {
      const chats = await api.library(id);
      const chat =
        requested && chats.some((c) => c.id === requested) ? await api.conversation(id, requested) : null;
      if (version !== s.libraryVersion) return;
      s.chats = chats;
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
        if (id === ui.selected) renderButtons(ui);
      }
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
    $('chats').replaceChildren(
      new Option(t('newChat'), ''),
      ...s.chats.map((c) => new Option(c.title + ' · ' + counted('stepCount', c.stepCount), c.id)),
    );
    $('chats').value = chat?.id || '';
    if ($('prompt').value !== s.draft) $('prompt').value = s.draft;
    const run = s.active?.mode === 'chat' ? s.active : s.lastChatRun;
    const turns = [...(chat?.turns || [])];
    if (run && (!chat || chat.id === run.chatId)) {
      const overlay = {
        runId: run.id,
        user: run.user || runTitle(run),
        events: run.events,
        started: run.started,
        ended: run.ended,
        activity: run.activity,
        status: run.status,
        reason: run.reason,
        assistant: run.result?.answer,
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
    $('open-recording').hidden = !chat?.recordingId || !chat.stepCount;
    $('open-recording').textContent = t('saveRecording', { steps: counted('stepCount', chat?.stepCount || 0) });
    $('manual-record-label').hidden = !chat?.id || ui.workspaceMode !== 'chat';
    $('manual-record').checked = !!s.recordManual;
  }

  return { drawChat, refreshLibrary, loadTurnDetails, loadOlderTurns };
}
