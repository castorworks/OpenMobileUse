import { t } from '../i18n/index.mjs';
import { canAct, label, preparation } from '../devices/access.mjs';

export function renderButtons(ui) {
  const { $, state } = ui;
  const s = state(),
    device = ui.devices.find((x) => x.id === ui.selected),
    enabled = canAct(ui),
    free = device?.available && !s.busy && !s.active && !['offline', 'connecting'].includes(ui.model?.connectionStatus),
    prepare = preparation(s),
    canStart = free && !device.needsReview && (!s.blockedReason || !!prepare),
    stopping = s.stopping || s.active?.status === 'cancelling';
  $('diagnose').disabled = !device || s.busy || !!s.active;
  $('refresh').disabled = !free;
  $('prepare-device').hidden = !prepare;
  $('prepare-device').disabled = !prepare || !canStart;
  if (prepare) $('prepare-device').textContent = t(prepare);
  $('gesture-modes').hidden = !!prepare;
  $('tap').disabled = !enabled || (!s.point && s.hit === null);
  $('back').disabled = !enabled || !s.frame.observationId;
  $('input').disabled = !enabled || !s.frame.observationId || !$('text').value;
  $('text').disabled = !enabled || !s.frame.observationId;
  $('control').disabled = !enabled;
  $('select-mode').disabled = !enabled;
  $('swipe-mode').disabled = !enabled;
  $('select-mode').setAttribute('aria-pressed', String(ui.mode === 'select'));
  $('swipe-mode').setAttribute('aria-pressed', String(ui.mode === 'swipe'));
  $('start').hidden = !!s.active;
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
