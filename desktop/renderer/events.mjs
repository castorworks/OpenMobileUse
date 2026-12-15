import { t, describe, uiMessages } from './i18n/index.mjs';
import { renderButtons } from './components/buttons.mjs';
import { withDetail } from './components/status.mjs';
import { applyBlockedStatus, hasCurrentChatFrame } from './devices/access.mjs';
import { runActive, displayRun } from './state.mjs';

function acceptRun(s, r) {
  if (runActive(r)) {
    if (s.completedRuns.has(r.id)) return false;
    if (s.active?.id === r.id && r.lastEventId < s.active.lastEventId) return false;
    if (s.active?.id !== r.id && s.frame) {
      // Keep the previous image visible while running, without retaining
      // manual write credentials if the next capture fails.
      s.frame = { ...s.frame, observationId: undefined, gestureObservationId: undefined };
      s.hit = s.point = null;
    }
    s.active = r;
  } else {
    s.completedRuns.add(r.id);
    if (s.completedRuns.size > 32) s.completedRuns.delete(s.completedRuns.values().next().value);
    if (r.mode !== 'chat') displayRun(s, r);
    if (s.active && s.active.id !== r.id) return false;
    s.active = null;
    if (r.mode === 'chat') s.lastChatRun = r;
    applyBlockedStatus(s, r.reason, r.result?.frame);
  }
  s.runVersion++;
  s.watchError = undefined;
  if (r.mode !== 'chat') s.current = r;
  return true;
}

export function bindEvents(ui, { status, preview, render, refreshLibrary, refreshScripts, onConnection, delay = setTimeout }) {
  const { $, api, state } = ui;
  const { message, setStatus, feedback } = status;
  const { markFrame, refresh, requireReview } = preview;

  $('refresh').onclick = () => refresh();
  $('stop').onclick = $('chat-stop').onclick = async () => {
    const id = ui.selected,
      s = state();
    if (!s.active) return;
    s.stopping = true;
    renderButtons(ui);
    try {
      await api.stop(id, s.active.id);
    } catch (e) {
      message(id, () => describe(e.message));
      s.stopping = false;
      renderButtons(ui);
    }
  };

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
      if (!acceptRun(s, r)) return;
      if (!s.active) {
        if (r.mode === 'chat') {
          refreshLibrary(event.device, r.chatId);
          if (ui.workspaceMode === 'script') refreshScripts();
        }
        s.stopping = false;
        if (r.reason === 'ACTION_OUTCOME_UNKNOWN') {
          requireReview(event.device);
          s.reviewAfterRun = true;
          message(event.device, () => t('outcomeRefreshing'), 'warning');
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
          s.stopping = false;
          markFrame(event.device, null);
        }
        if (ui.selected === event.device) render();
      }
    }
  });
}
