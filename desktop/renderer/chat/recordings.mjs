import { counted, describe, nice, t } from '../i18n/index.mjs';
import { label } from '../devices/access.mjs';
import { runActive } from '../state.mjs';

export function bindRecordings(ui, { busy, message }) {
  const { $, api, state } = ui;
  const dialog = $('replay-dialog'), reviewed = $('replay-reviewed'), confirm = $('replay-confirm');
  let review;

  function clear() {
    review = undefined;
    reviewed.checked = false;
    confirm.disabled = true;
    $('replay-source').textContent = $('replay-target').textContent = '';
    if (dialog.open) dialog.close();
  }
  function discard() {
    const ticket = review?.ticket;
    clear();
    if (ticket) void api.discardReplay(ticket).catch(() => {});
  }
  function sync() {
    const device = ui.devices.find(item => item.id === ui.selected), s = state();
    const offline = ui.model?.connectionStatus !== 'online';
    const blocked = offline || s.active || s.busy || ui.recorder?.active || s.loadingChat;
    const unavailable = blocked || !device?.available || device.busy || device.needsReview ||
      s.blockedReason || s.pendingActions.length || s.reviewAfterRun || s.watchError;
    $('export-recording').hidden = !s.chat?.recordingId;
    $('export-recording').disabled = !!blocked;
    $('open-replay').disabled = !!unavailable;
    if (review && (offline || review.id !== ui.selected || review.owner !== s || review.platform !== device?.platform))
      discard();
    confirm.disabled = !review || !reviewed.checked || !!unavailable;
    const report = s.active?.mode === 'replay' ? s.active : s.replayReport;
    const status = $('replay-status');
    status.hidden = !report;
    if (report) {
      const steps = report.result?.completedSteps ?? report.events?.filter(event => event.kind === 'step').length;
      const detail = runActive(report) ? t('replayRunning') : nice(report.status);
      status.textContent = [t('runReplay'), detail, steps !== undefined && counted('stepCount', steps),
        describe(report.reason || report.cleanupError)].filter(Boolean).join(' · ');
    }
  }

  $('export-recording').onclick = () => {
    sync();
    const id = ui.selected, chat = state().chat;
    if (!chat?.recordingId || $('export-recording').disabled) return;
    return busy(id, async () => {
      if (await api.exportRecording(id, chat.id, chat.revision)) message(id, () => t('recordingSaved'), 'success');
    });
  };
  $('open-replay').onclick = () => {
    sync();
    if (review || $('open-replay').disabled) return;
    const id = ui.selected, device = ui.devices.find(item => item.id === id);
    return busy(id, async owner => {
      const file = await api.reviewRecording(id, device.platform);
      if (!file) return;
      review = { id, owner, platform: device.platform, ticket: file.ticket };
      if (ui.selected !== id || state() !== owner || ui.workspaceMode !== 'chat' ||
          ui.model?.connectionStatus !== 'online') return discard();
      reviewed.checked = false;
      confirm.disabled = true;
      $('replay-target').textContent = [label(ui, device), id, ui.model.endpoint, counted('stepCount', file.count)]
        .filter(Boolean).join(' · ');
      $('replay-source').textContent = file.source;
      $('replay-source').scrollTop = 0;
      dialog.showModal();
      $('replay-cancel').focus();
    });
  };
  reviewed.onchange = sync;
  $('replay-cancel').onclick = discard;
  dialog.oncancel = event => { event.preventDefault(); discard(); };
  confirm.onclick = () => {
    sync();
    if (!dialog.open || confirm.disabled) return;
    const { id, ticket } = review;
    return busy(id, async s => {
      // The preload checks this exact click while the review is still open.
      const accepted = api.confirmReplay(ticket, id);
      clear();
      s.replayReport = undefined;
      await accepted;
    });
  };
  return { sync };
}
