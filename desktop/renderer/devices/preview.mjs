import { t, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { withDetail } from '../components/status.mjs';
import { canReview, frameLifetime } from './access.mjs';

export function createPreview(ui, { renderFrame, render, status }) {
  const { $, api, state } = ui;
  const { renderNotice, message } = status;

  function markFrame(id, frame) {
    const s = state(id);
    const device = ui.devices.find(item => item.id === id);
    if (device) device.screenState = undefined;
    s.frame = frame;
    if (frame?.blockedReason || frame?.visualFallback || frame?.observationId || frame?.gestureObservationId ||
        frame?.backObservationId || frame?.screenState?.lock === 'unlocked') {
      s.blockedReason = frame.blockedReason;
      s.diagnostic = { controllable: !s.blockedReason, visualFallback: frame.visualFallback === true };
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

  function showRefresh(id, { frame, unconfirmed }) {
    state(id).watchError = undefined;
    const device = ui.devices.find(t => t.id === id);
    // A completed capture supersedes the busy flag from an earlier scan
    // during a run. The next operation still checks the service's device lock.
    if (frame && device) device.busy = false;
    if (unconfirmed) {
      state(id).pendingActions = unconfirmed;
      if (device) device.needsReview = unconfirmed.length > 0;
    }
    markFrame(id, frame || null);
    if (frame && !unconfirmed && device?.needsReview) {
      message(id, () => t('reviewForbidden'), 'warning');
    }
  }

  $('review-action').onclick = async () => {
    if (!canReview(ui)) return;
    const id = ui.selected, action = state().pendingActions[0], observation = state().frame.observationId;
    await busy(id, async (s) => {
      try {
        await api.acknowledgeAction(id, action.id, observation);
      } catch (error) {
        // A changed screen must be shown to the operator before another
        // decision. Never retry an acknowledgement on a replacement token.
        markFrame(id, null);
        throw error;
      }
      await refreshFrame(id);
      if (!s.pendingActions.length && !s.notice) message(id, () => t('reviewAccepted'), 'success');
    });
  };

  async function refreshFrame(id) {
    const s = state(id), version = s.connectionVersion;
    const current = () => ui.states.get(id) === s && s.connectionVersion === version;
    try {
      const result = await api.refresh(id);
      if (!current()) return;
      showRefresh(id, result);
      return result.frame;
    } catch (error) {
      if (!current()) return;
      markFrame(id, null);
      // A moving image invalidates the preview without failing device diagnostics.
      if (error.message !== 'STALE_OBSERVATION') state(id).diagnostic = { controllable: false };
      throw error;
    }
  }

  function refresh(id = ui.selected) {
    return busy(id, async (s) => {
      const review = s.reviewAfterRun;
      s.reviewAfterRun = false;
      const frame = await refreshFrame(id);
      if (!frame) return;
      if (review === 'review' && !s.notice && !s.pendingActions.length)
        message(id, () => t('outcomeRefreshed'), 'warning');
      else if (review === 'manual' && !s.notice && !s.pendingActions.length && !s.blockedReason &&
          (frame?.observationId || frame?.gestureObservationId))
        message(id, () => t('manualReady'), 'info');
      else if (!s.notice && !s.blockedReason && !s.pendingActions.length && frame.controlsChangedDuringCapture)
        message(id, () => t(frame.gestureObservationId ? 'captureChangedWithGestures' :
          frame.backObservationId ? 'captureChangedWithBack' : 'captureChanged'), 'info');
    });
  }

  return { busy, markFrame, refresh, refreshFrame, requireReview, showRefresh };
}
