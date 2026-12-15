import { t, counted, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { withDetail } from '../components/status.mjs';
import { frameLifetime } from './access.mjs';

export function createPreview(ui, { renderFrame, render, status }) {
  const { api, state } = ui;
  const { renderNotice, message } = status;

  function markFrame(id, frame) {
    const s = state(id);
    s.frame = frame;
    if (frame?.blockedReason || frame?.observationId || frame?.gestureObservationId || frame?.screenState?.lock === 'unlocked') {
      s.blockedReason = frame.blockedReason;
      s.diagnostic = { controllable: !s.blockedReason };
    }
    clearTimeout(s.expiryTimer);
    const remaining = frameLifetime(frame);
    if (Number.isFinite(remaining) && remaining > 0)
      s.expiryTimer = setTimeout(() => {
        if (ui.selected === id && s.frame === frame) renderFrame();
      }, remaining + 1);
    s.hit = null;
    s.point = null;
    if (id === ui.selected) renderFrame();
  }

  async function busy(id, fn) {
    const s = state(id);
    if (s.busy || s.active) return;
    s.busy = true;
    s.notice = '';
    if (id === ui.selected) {
      renderButtons(ui);
      renderFrame();
      renderNotice();
    }
    try {
      await fn(s);
    } catch (e) {
      if (e.message === 'PENDING_ACTION_REVIEW_REQUIRED') {
        requireReview(id);
        await refreshFrame(id).catch(error => message(id, () => withDetail(t('captureFailed'), describe(error.message)), 'warning'));
      } else message(id, () => describe(e.message));
    } finally {
      s.busy = false;
      if (id === ui.selected) {
        render();
        if (s.reviewAfterRun && !s.active) void refresh(id);
      }
    }
  }

  function requireReview(id) {
    const device = ui.devices.find(t => t.id === id);
    if (device) device.needsReview = true;
    markFrame(id, null);
  }

  function showRefresh(id, { frame, unconfirmed, reviewError }) {
    state(id).watchError = undefined;
    const device = ui.devices.find(t => t.id === id);
    if (unconfirmed) {
      state(id).pendingActions = unconfirmed;
      if (device) device.needsReview = unconfirmed.length > 0;
    }
    markFrame(id, frame || null);
    if (reviewError) {
      message(id, () => withDetail(
        counted('pendingActions', unconfirmed.length),
        reviewError === 'STALE_OBSERVATION' ? t('unstableScreen') : describe(reviewError),
      ), 'warning');
    } else if (frame && !unconfirmed && device?.needsReview) {
      message(id, () => t('reviewForbidden'), 'warning');
    }
  }

  async function refreshFrame(id) {
    try {
      const result = await api.refresh(id);
      showRefresh(id, result);
      return result.frame;
    } catch (error) {
      markFrame(id, null);
      state(id).diagnostic = { controllable: false };
      throw error;
    }
  }

  function refresh(id = ui.selected) {
    return busy(id, async (s) => {
      const review = s.reviewAfterRun;
      s.reviewAfterRun = false;
      const frame = await refreshFrame(id);
      if (review && !s.notice && !s.pendingActions.length)
        message(id, () => t('outcomeRefreshed'), 'warning');
      else if (!s.notice && !s.pendingActions.length && frame.controlsChangedDuringCapture)
        message(id, () => t(frame.gestureObservationId ? 'captureChangedWithGestures' : 'captureChanged'), 'info');
    });
  }

  return { busy, markFrame, refresh, requireReview, showRefresh };
}
