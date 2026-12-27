import { t, clock, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { withDetail } from '../components/status.mjs';
import { deviceBadge, preparation, frameLifetime } from './access.mjs';

export function createFrameView(ui) {
  const { $, state } = ui;

  function fit() {
    const live = $('live-screen'), canvas = $('canvas');
    const screen = live.hidden ? $('screen') : live;
    const width = live.hidden ? $('shot').naturalWidth : live.width;
    const height = live.hidden ? $('shot').naturalHeight : live.height;
    if (screen.hidden || !width || !height) return;
    const scale = Math.min(
      (canvas.clientWidth - 30) / width,
      (canvas.clientHeight - 30) / height,
    );
    screen.style.width = Math.max(1, width * scale) + 'px';
    screen.style.height = Math.max(1, height * scale) + 'px';
  }
  let drawnFrame;
  new ResizeObserver(fit).observe($('canvas'));
  $('shot').onload = () => {
    ui.displayedFrame = drawnFrame;
    fit();
    renderButtons(ui);
  };

  function renderFrame() {
    const s = state(), live = ui.live.sync(), video = $('live-screen');
    $('manual-controls').dataset.live = String(live.streaming);
    // An encoder can take time to come online (notably while WDA starts).
    // Keep showing the last known capture and its time until a live frame
    // arrives. The read-only guard also applies to this fallback.
    const f = live.format ? null : s.frame;
    video.hidden = !live.format;
    if (live.format) fit();
    $('no-frame').hidden = !!f || !!live.format;
    $('screen').hidden = !f;
    const device = ui.devices.find(item => item.id === ui.selected);
    const empty = !ui.selected ? 'selectDeviceForFrame' :
      live.streaming ? live.connecting : s.busy ? 'readingScreen' : 'refreshForFrame';
    $('empty-label').textContent = device && !device.available ? deviceBadge(device, s)[1] : t(empty);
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
    $('control').options[0].textContent = t(f?.visualFallback ? 'selectVisualPoint' : 'selectControl');
    $('text').placeholder = t(f?.visualFallback ? 'visualInputUnavailable' : 'enterText');
    $('control').value = s.hit === null ? '' : String(s.hit);
    const time = $('frame-time'), size = live.format ? video : f;
    time.dataset.live = String(!!live.format);
    time.textContent = live.format ? t(live.format === 'png' ? 'liveImages' : 'liveVideo') :
      live.streaming ? t(live.connecting) : live.paused ? t('pausedLive') : f ? clock(f.observedAt) : t('noCapture');
    const foreground = f?.app || (f ? t('sessionFrame') : t('waitingCapture'));
    const codec = { h264: 'H.264', jpeg: 'MJPEG', png: 'PNG' };
    const source = live.format ? codec[live.format] :
      (live.paused || live.streaming) && f ? [clock(f.observedAt), foreground].filter(Boolean).join(' · ') : foreground;
    const visual = live.format ? s.diagnostic?.visualFallback && s.diagnostic.controllable : f?.visualFallback;
    $('foreground').textContent = visual && !s.blockedReason ? t('visualMode') + ' · ' + source : source;
    $('geometry').textContent = size?.width ? size.width + ' × ' + size.height : '';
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
    if (live.streaming) {
      if (s.active || device?.busy) hint = t('liveRunning');
      else if (!live.format) hint = t(live.connecting);
      else if (live.focused === false) hint = t('liveInactive');
      else if (!live.interactive && !s.busy) hint = t('liveReadOnly');
      else if (s.blockedReason) hint = withDetail(describe(s.blockedReason), t('liveCheckAgain'));
      else if (live.clipboard) {
        hint = withDetail(t('liveNativeGestures'), t(live.keyboard ? 'liveKeyboard' : 'liveClipboard',
          { key: navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+' }));
        if (ui.workspaceMode === 'guide') hint = withDetail(hint, t('liveKeyboardRecording'));
      }
      else if (live.nativeTouch) hint = t('liveNativeGestures');
      else hint = t(device?.platform === 'ios' ? 'liveGesturesIos' : 'liveGestures');
    } else if (s.active) hint = t('showingLatestFrame');
    else if (s.pendingActions.length && !f?.observationId) hint = t('reviewRefresh');
    else if (preparation(s)) hint = t('autoPrepareDevice');
    else if (s.blockedReason) hint = withDetail(describe(s.blockedReason), t('refreshToControl'));
    else if (frameLifetime(f) <= 0) hint = t('expiredFrame');
    else if (ui.mode === 'swipe') hint = t('swipeInstructions');
    else if (control) hint = control.id || control.role;
    else if (s.point) hint = t('tapInstructions');
    else if (live.unavailable) hint = t(live.unavailable);
    $('manual-hint').textContent = hint;
    renderButtons(ui);
  }

  return renderFrame;
}
