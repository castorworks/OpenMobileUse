import { t, clock, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { withDetail } from '../components/status.mjs';
import { preparation, frameLifetime } from './access.mjs';

export function createFrameView(ui) {
  const { $, state } = ui;

  function fit() {
    const img = $('shot'),
      canvas = $('canvas'),
      screen = $('screen');
    if (!img.naturalWidth || screen.hidden) return;
    const scale = Math.min(
      (canvas.clientWidth - 30) / img.naturalWidth,
      (canvas.clientHeight - 30) / img.naturalHeight,
    );
    screen.style.width = Math.max(1, img.naturalWidth * scale) + 'px';
    screen.style.height = Math.max(1, img.naturalHeight * scale) + 'px';
  }
  let drawnFrame;
  new ResizeObserver(fit).observe($('canvas'));
  $('shot').onload = () => {
    ui.displayedFrame = drawnFrame;
    fit();
    renderButtons(ui);
  };

  function renderFrame() {
    const s = state(),
      f = s.frame;
    $('no-frame').hidden = !!f;
    $('screen').hidden = !f;
    $('empty-label').textContent = !ui.selected
      ? t('selectDeviceForFrame')
      : s.busy
        ? t('readingScreen')
        : t('refreshForFrame');
    if (f !== drawnFrame) {
      drawnFrame = f;
      ui.displayedFrame = null;
      if (f) $('shot').src = f.image;
      else $('shot').removeAttribute('src');
      const list = [new Option('', '')];
      for (const [i, c] of (f?.controls || []).entries()) {
        if (c.enabled && !c.secret && (c.id || c.labels.length || c.focusOnly)) {
          const card = c.cardSelector;
          const position = card?.cardX === undefined ? '' : `(${Math.round(card.cardX * 100)}%, ${Math.round(card.cardY * 100)}%)`;
          const title = [c.focusOnly ? t('focusedInput') : c.labels[0] || c.id, card?.within, position, c.role.split('.').pop()];
          list.push(new Option(title.filter(Boolean).join(' · '), String(i)));
        }
      }
      $('control').replaceChildren(...list);
    }
    $('control').options[0].textContent = t('selectControl');
    $('control').value = s.hit === null ? '' : String(s.hit);
    $('frame-time').textContent = f ? clock(f.observedAt) : t('noCapture');
    $('foreground').textContent = f?.app || (f ? t('sessionFrame') : t('waitingCapture'));
    $('geometry').textContent = f?.width ? f.width + ' × ' + f.height : '';
    const control = f?.controls[s.hit],
      o = $('outline');
    o.hidden = !control;
    if (control) {
      const b = control.bounds;
      Object.assign(o.style, {
        left: (100 * b.x) / f.actionWidth + '%',
        top: (100 * b.y) / f.actionHeight + '%',
        width: (100 * b.width) / f.actionWidth + '%',
        height: (100 * b.height) / f.actionHeight + '%',
      });
    }
    const p = $('point');
    p.hidden = !s.point;
    if (s.point) {
      p.style.left = 100 * s.point.x + '%';
      p.style.top = 100 * s.point.y + '%';
    }
    let hint = '';
    if (s.active) hint = t('showingLatestFrame');
    else if (s.pendingActions.length && !f?.observationId) hint = t('reviewRefresh');
    else if (preparation(s)) hint = t('autoPrepareDevice');
    else if (s.blockedReason) hint = withDetail(describe(s.blockedReason), t('refreshToControl'));
    else if (frameLifetime(f) <= 0) hint = t('expiredFrame');
    else if (ui.mode === 'swipe') hint = t('swipeInstructions');
    else if (control) hint = control.id || control.role;
    else if (s.point) hint = t('tapInstructions');
    $('manual-hint').textContent = hint;
    renderButtons(ui);
  }

  return renderFrame;
}
