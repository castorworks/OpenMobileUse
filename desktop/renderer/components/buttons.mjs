import { t, nice, clock } from '../i18n/index.mjs';
import { canAct, canReview, label, preparation } from '../devices/access.mjs';

const cannotResume = new Set([
  'ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED', 'PENDING_ACTION_REVIEW_REQUIRED',
  'RESUME_REVIEW_REQUIRED',
  'ACTION_NOT_AUTHORIZED', 'ACTION_NOT_VERIFIED', 'INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED',
  'SWIPE_RESULT_UNCONFIRMED', 'COMMENT_CLOSE_UNCONFIRMED', 'VIDEO_PAUSE_UNCONFIRMED',
]);

// Reopened conversations use their latest persisted turn. Do not offer an
// earlier turn while its replacement is still loading or after a failed load.
export function resumable(s) {
  const last = s.chat?.turns?.at(-1);
  return !!(s.chat?.id && s.chat.revision && !s.lastChatRun && !s.active && last &&
    (['needs_review', 'cancelled'].includes(last.status) || (last.status === 'failed' && last.reason === 'RUN_INTERRUPTED')) &&
    !cannotResume.has(last.reason));
}

export function renderButtons(ui) {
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
  $('prepare-device').disabled = !prepare || !canStart;
  if (prepare) $('prepare-device').textContent = t(prepare);
  $('gesture-modes').hidden = !!prepare;
  $('tap').disabled = !enabled || (!s.point && (s.hit === null || !!s.frame.controls?.[s.hit]?.focusOnly));
  $('back').disabled = !enabled || !s.frame.observationId;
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
  $('resume-task').hidden = !resumable(s);
  $('chat-resume').disabled = !resumable(s) || s.loadingChat || !enabled;
  $('resume-hint').textContent = t(enabled || s.busy ? 'resumeHint' : 'resumeRefresh');
  $('chat-stop').hidden = !s.active;
  $('stop').hidden = !s.active || s.active.mode === 'chat';
  $('start').disabled = !canStart || s.loadingChat || !s.draft.trim();
  $('open-recording').disabled = s.loadingChat || !!s.active;
  $('new-chat').disabled = !ui.selected || !free || s.loadingChat;
  $('chats').disabled = !ui.selected || !free || s.loadingChat;
  $('prompt').disabled = !device?.available;
  $('manual-record').disabled = !canStart || !!s.blockedReason;
  if (ui.workspaceMode === 'script') {
    $('script-target').textContent = device?.available
      ? t('runTarget', { device: label(ui, device) })
      : t('chooseScriptTarget');
    for (const button of $('script-list').querySelectorAll('[data-platforms]')) {
      const compatible = !!device && button.dataset.platforms.split(',').includes(device.platform);
      button.disabled = !canStart || !compatible || button.dataset.archived === 'true';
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
