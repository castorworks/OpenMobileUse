import { t, nice, clock } from '../i18n/index.mjs';
import { actionObservation, canAct, canReview, label, preparation } from '../devices/access.mjs';
import { resumeState } from '../chat/continuation.mjs';

export function renderButtons(ui) {
  ui.recorder?.sync();
  const { $, state } = ui;
  const s = state(),
    device = ui.devices.find((x) => x.id === ui.selected),
    enabled = canAct(ui),
    free = device?.available && !s.busy && !s.active && !['offline', 'connecting'].includes(ui.model?.connectionStatus),
    prepare = preparation(s),
    canStart = free && !device.needsReview && !s.pendingActions.length && (!s.blockedReason || !!prepare),
    stopping = s.stopping || s.active?.status === 'cancelling';
  $('diagnose').disabled = !device || s.busy || !!s.active;
  $('refresh').disabled = !free;
  const pending = s.pendingActions[0];
  $('review-action').hidden = !pending;
  $('review-action').disabled = !canReview(ui);
  if (pending) $('review-action').textContent = t('acceptCurrentState', {
    action: nice(pending.action), time: clock(pending.dispatchedAt),
  });
  $('prepare-device').hidden = !prepare;
  $('prepare-device').disabled = !prepare || !canStart || !!ui.live?.streaming;
  if (prepare) $('prepare-device').textContent = t(prepare);
  $('gesture-modes').hidden = !!prepare;
  $('tap').disabled = !enabled || (!s.point && (s.hit === null || !!s.frame.controls?.[s.hit]?.focusOnly));
  $('back').disabled = !actionObservation(ui, 'back');
  $('input').disabled = !enabled || !s.frame.observationId || !$('text').value;
  $('text').disabled = !enabled || !s.frame.observationId;
  $('control').disabled = !enabled;
  $('select-mode').disabled = !enabled;
  $('swipe-mode').disabled = !enabled;
  $('select-mode').setAttribute('aria-pressed', String(ui.mode === 'select'));
  $('swipe-mode').setAttribute('aria-pressed', String(ui.mode === 'swipe'));
  $('start').hidden = !!s.active;
  $('chat-takeover').hidden = s.active?.mode !== 'chat';
  $('chat-takeover').disabled = !s.active || stopping;
  $('chat-takeover').textContent = t(s.takeoverRun ? 'takingOver' : 'takeOver');
  const resume = resumeState(ui);
  $('resume-task').hidden = !resume;
  $('chat-resume').disabled = !resume?.enabled;
  const hint = ui.live?.streaming && resume?.hint === 'resumeRefresh' ? 'resumePauseLive' : resume?.hint;
  $('resume-hint').textContent = hint ? t(hint) : '';
  $('chat-stop').hidden = !s.active;
  $('stop').hidden = !s.active || s.active.mode === 'chat';
  $('start').disabled = !canStart || s.loadingChat || !s.draft.trim();
  $('open-recording').disabled = s.loadingChat || !!s.active;
  $('new-chat').disabled = !ui.selected || !free || s.loadingChat;
  $('chats').disabled = !ui.selected || !free || s.loadingChat;
  const chatBusy = !!s.chat && (s.active?.chatId === s.chat.id || !!s.chat.activeRunId);
  $('chat-search').disabled = !ui.selected || s.loadingChats;
  $('rename-chat').disabled = !s.chat || s.loadingChat || s.chatAction || chatBusy;
  $('delete-chat').disabled = !s.chat || s.loadingChat || s.chatAction || chatBusy;
  $('more-chats').hidden = !s.chatCursor;
  $('more-chats').disabled = s.loadingChats;
  $('prompt').disabled = !device?.available;
  $('manual-record').disabled = !canStart || !!s.blockedReason;
  if (ui.workspaceMode === 'script') {
    $('script-target').textContent = device?.available
      ? t('runTarget', { device: label(ui, device) })
      : t('chooseScriptTarget');
    for (const button of $('script-list').querySelectorAll('[data-platforms]')) {
      const compatible = !!device && button.dataset.platforms.split(',').includes(device.platform);
      button.disabled = !canStart || !compatible;
      button.title = device && !compatible ? t('incompatibleTarget') : '';
    }
  }
  $('stop').disabled = !s.active || stopping;
  $('chat-stop').disabled = $('stop').disabled;
  $('chat-stop').textContent = stopping
    ? t('stopping')
    : s.active?.mode === 'script'
      ? t('stopScript')
      : t('stop');
  $('stop').textContent = stopping ? t('stopping') : t('stopTaskButton');
}
