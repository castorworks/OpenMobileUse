import { t } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { resumeState } from './continuation.mjs';

export function bindComposer(ui, { history, busy, showModel }) {
  const { $, api, state } = ui;
  const { loadOlderTurns, refreshLibrary, drawChat } = history;

  $('older-turns').onclick = () => loadOlderTurns();
  $('chats').onchange = () => {
    const s = state();
    s.draft = '';
    s.guideRef = undefined;
    s.lastChatRun = null;
    s.recordManual = false;
    refreshLibrary(ui.selected, $('chats').value);
  };
  $('new-chat').onclick = () => {
    const s = state();
    s.libraryVersion++;
    s.chat = null;
    s.lastChatRun = null;
    s.draft = '';
    s.guideRef = undefined;
    s.recordManual = false;
    drawChat();
    renderButtons(ui);
    $('prompt').focus();
  };
  $('manual-record').onchange = () => {
    state().recordManual = $('manual-record').checked;
  };
  $('guide-chip').onclick = () => {
    state().guideRef = undefined;
    drawChat();
    $('prompt').focus();
  };
  $('prompt').oninput = () => {
    state().draft = $('prompt').value;
    renderButtons(ui);
  };
  $('prompt').onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (!$('start').disabled && !$('start').hidden) {
      e.preventDefault();
      $('start').click();
    }
  };

  $('start').onclick = () => submit(false);
  $('chat-resume').onclick = () => submit(true);

  async function submit(resume) {
    const id = ui.selected;
    if (!id || state().loadingChat || state().active || state().busy) return;
    if (resume ? !resumeState(ui)?.enabled : !state().draft.trim() || $('start').disabled) return;
    if (ui.model?.needsKey) {
      showModel();
      return;
    }
    await busy(id, async (s) => {
      const submitted = resume ? t('resumeCommand') : s.draft;
      const ref = !resume && s.guideRef;
      await api.start(id, 'chat', { message: submitted.trim(), chatId: s.chat?.id, revision: s.chat?.revision,
        ...(ref && { guideRef: { id: ref.id, version: ref.version } }) });
      if (ref && s.guideRef === ref) s.guideRef = undefined;
      if (!resume && s.draft === submitted) s.draft = '';
    });
  }

  function composer() {
    if (ui.workspaceMode === 'chat') drawChat();
    $('model-line').textContent = ui.model?.model || t('defaultModel');
    $('model-line').title = ui.model?.endpoint || '';
  }

  return composer;
}
