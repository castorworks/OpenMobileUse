import { t, nice, clock } from '../i18n/index.mjs';
import { actionObservation, canAct, canReview, canUseSystemKeys, preparation } from '../devices/access.mjs';
import { canSaveDisplayedScreen } from '../devices/screenshot.mjs';
import { resumeState } from '../chat/continuation.mjs';
import { chatIsBusy } from '../state.mjs';

export function renderShortcuts(ui) {
  const { $, state } = ui;
  const device = ui.devices.find(x => x.id === ui.selected);
  $('phone-shortcuts').hidden = !device?.available;
  const keys = canUseSystemKeys(ui);
  $('quick-home').disabled = $('quick-recents').disabled = $('quick-keyboard').disabled = !keys;
  const ios = device?.platform === 'ios';
  $('quick-back').disabled = !keys || (ios && !actionObservation(ui, 'back'));
  $('quick-back').title = t(ios && ui.live?.streaming ? 'liveIosBack' : 'quickBack');
  $('quick-screenshot').disabled = !!(state().busy || state().active) || !canSaveDisplayedScreen(ui);
}

export function renderButtons(ui) {
  ui.recorder?.sync();
  ui.guides?.sync();
  ui.recordings?.sync();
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
  renderShortcuts(ui);
  $('text').disabled = !actionObservation(ui, 'input');
  $('input').disabled = $('text').disabled || !$('text').value;
  $('control').disabled = !enabled || !!s.frame.visualFallback;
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
  $('start').disabled = !canStart || s.loadingChat || !s.draft.trim();
  $('learn-chat').disabled = s.loadingChat || !!s.active || !!ui.recorder?.active;
  $('new-chat').disabled = !ui.selected || !free || s.loadingChat;
  $('chats').disabled = !ui.selected || !free || s.loadingChat;
  const chatBusy = s.chat && chatIsBusy(s, s.chat);
  $('chat-search').disabled = !ui.selected || s.loadingChats;
  $('rename-chat').disabled = !s.chat || s.loadingChat || s.chatAction || chatBusy;
  $('delete-chat').disabled = !s.chat || s.loadingChat || s.chatAction || chatBusy;
  $('manage-chats').disabled = !ui.selected || s.loadingChats || s.chatAction;
  $('more-chats').hidden = !s.chatCursor;
  $('more-chats').disabled = s.loadingChats;
  $('prompt').disabled = !device?.available;
  $('manual-record').disabled = !canStart || !!s.blockedReason;
  $('chat-stop').disabled = !s.active || stopping;
  $('chat-stop').textContent = stopping ? t('stopping') : t('stop');
}
