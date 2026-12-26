import { t, describe, uiMessages } from './i18n/index.mjs';
import { renderButtons } from './components/buttons.mjs';
import { withDetail } from './components/status.mjs';
import { applyBlockedStatus, hasCurrentChatFrame } from './devices/access.mjs';
import { runActive, displayRun } from './state.mjs';

function acceptRun(s, r, continuedBy) {
  if (runActive(r)) {
    if (s.completedRuns.has(r.id)) return false;
    if (s.active?.id === r.id && r.lastEventId < s.active.lastEventId) return false;
    if (s.active?.id !== r.id && s.frame) {
      // Keep the previous image visible while running, without retaining
      // manual write credentials if the next capture fails.
      s.frame = { ...s.frame, observationId: undefined, gestureObservationId: undefined, backObservationId: undefined };
      s.hit = s.point = null;
    }
    s.active = r;
  } else {
    s.completedRuns.add(r.id);
    if (s.completedRuns.size > 32) s.completedRuns.delete(s.completedRuns.values().next().value);
    if (r.mode !== 'chat') displayRun(s, r);
    if (s.active && s.active.id !== r.id) return false;
    if (continuedBy) {
      // Keep manual controls locked until the accepted run arrives. A
      // fast child may send only a terminal event. Switch IDs now so its
      // completion is accepted even if no running event ever arrives.
      if (s.takeoverRun === r.id) s.takeoverRun = continuedBy;
      s.active = { id: continuedBy, mode: 'chat', chatId: r.chatId, status: 'queued',
        automatic: (r.automatic || 0) + 1, events: [], lastEventId: 0 };
      s.runVersion++;
      return true;
    }
    s.active = null;
    if (r.mode === 'chat') s.lastChatRun = r;
    applyBlockedStatus(s, r.reason, r.result?.frame);
  }
  s.runVersion++;
  s.watchError = undefined;
  if (r.mode !== 'chat') s.current = r;
  return true;
}

export function bindEvents(ui, { status, preview, render, refreshLibrary, onConnection, delay = setTimeout }) {
  const { $, api, state } = ui;
  const { message, setStatus, feedback } = status;
  const { markFrame, refresh, requireReview } = preview;

  $('refresh').onclick = () => refresh();
  $('chat-stop').onclick = () => stop(false);
  $('chat-takeover').onclick = () => stop(true);
  async function stop(takeover) {
    const id = ui.selected,
      s = state();
    if (!s.active || s.stopping || s.active.status === 'cancelling' || (takeover && s.active.mode !== 'chat')) return;
    const runId = s.active.id;
    s.takeoverRun = takeover ? runId : undefined;
    s.stopRequest = runId;
    s.stopping = true;
    renderButtons(ui);
    try {
      // Cancellation is a request. Keep the manual controls locked until the
      // terminal event, including when the driver has an in-flight action.
      await api.stop(id, runId);
    } catch (e) {
      // A failed cancellation may arrive after an automatic handoff.
      if (s.stopRequest !== runId) return;
      message(id, () => describe(e.message));
      s.stopRequest = undefined;
      s.stopping = false;
      s.takeoverRun = undefined;
      renderButtons(ui);
    }
  }

  api.onEvent((event) => {
    if (event.type === 'setup') {
      const detail = () => event.messageKey && Object.hasOwn(uiMessages, event.messageKey)
        ? t(event.messageKey, event.messageValues) : event.message;
      setStatus('scan-status', detail);
      feedback('settings-status', detail, 'info');
      return;
    }
    if (event.type === 'connection') return onConnection(event);
    const s = state(event.device);
    if (event.type === 'run') {
      const r = event.record;
      const continuedBy = !s.completedRuns.has(event.continuedBy) && event.continuedBy;
      if (!acceptRun(s, r, continuedBy)) return;
      s.replayReport = r.mode === 'replay' ? r : undefined;
      if (continuedBy) {
        refreshLibrary(event.device, r.chatId);
        return;
      }
      if (!s.active) {
        if (r.mode === 'chat') {
          refreshLibrary(event.device, r.chatId);
          if (r.cleanupError === 'AUTO_CONTINUATION_UNCONFIRMED')
            message(event.device, () => describe(r.cleanupError), 'warning');
        }
        const takeover = s.takeoverRun === r.id;
        s.stopRequest = undefined;
        s.stopping = false;
        s.takeoverRun = undefined;
        const unknown = ['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(r.reason);
        if (unknown || takeover) {
          if (unknown) {
            requireReview(event.device);
            message(event.device, () => t('outcomeRefreshing'), 'warning');
          } else markFrame(event.device, null);
          s.reviewAfterRun = unknown ? 'review' : 'manual';
          if (ui.selected === event.device) void refresh(event.device);
        } else if (ui.selected === event.device) {
          delay(() => {
            if (ui.selected === event.device && !state().active && !state().busy && !hasCurrentChatFrame(ui, r))
              refresh(event.device);
          }, 200);
        }
      }
      if (ui.selected === event.device) render();
    } else if (s.active?.id === event.runId) {
      if (event.type === 'frame') markFrame(event.device, event.frame);
      if (event.type === 'frameError') {
        message(event.device, () => withDetail(t('frameError'), describe(event.error)));
      }
      if (event.type === 'runConnectionError') {
        s.watchError = event.error;
        if (event.stopped) {
          s.runVersion++;
          if (s.current?.id === event.runId)
            s.current = { ...s.current, status: 'disconnected', reason: event.error };
          s.active = null;
          s.stopRequest = undefined;
          s.stopping = false;
          s.takeoverRun = undefined;
          markFrame(event.device, null);
        }
        if (ui.selected === event.device) render();
      }
    }
  });
}
