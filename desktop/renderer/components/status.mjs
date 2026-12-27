import { displayLanguage, counted, describe, t } from '../i18n/index.mjs';

export function withDetail(message, detail) {
  return detail ? message + (displayLanguage === 'en' ? ' ' : '') + detail : message;
}

export function createStatus(ui) {
  const { $, state } = ui;

  function message(id, value, tone = 'error') {
    state(id).notice = value || '';
    state(id).noticeTone = tone;
    if (id === ui.selected) renderNotice();
  }
  const statusText = new Map();

  function resolveText(text) {
    return typeof text === 'function' ? text() : text;
  }
  function setStatus(id, text) {
    if (typeof text === 'function') statusText.set(id, text);
    else statusText.delete(id);
    $(id).textContent = resolveText(text);
  }
  function feedback(id, text, tone) {
    $(id).dataset.tone = tone;
    setStatus(id, text);
  }

  function renderNotice() {
    const s = state();
    const count = ui.selected ? s.pendingActions.length : 0;
    const pending = count ? withDetail(counted('pendingActions', count), t('reviewHint')) : '';
    const device = ui.devices.find(item => item.id === ui.selected);
    const issue = device?.state === 'offline' ? 'DEVICE_OFFLINE' :
      device?.state === 'driver_unavailable' ? device.errorCode : undefined;
    const note = ui.selected ? describe(issue || s.watchError) || resolveText(s.notice) || pending : '';
    if (note && ($('notice').hidden || $('notice').textContent !== note)) $('phone-tools').scrollTop = 0;
    $('notice').hidden = !note;
    feedback('notice', note, (issue || s.watchError ? 'warning' : s.notice ? s.noticeTone : count ? 'warning' : 'info') || 'info');
  }

  function translateStatus() {
    for (const [id, text] of statusText) $(id).textContent = text();
  }

  return { renderNotice, message, feedback, setStatus, translateStatus };
}
