import { t, nice, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { withDetail } from '../components/status.mjs';
import { actionObservation, canAct, canUseSystemKeys, applyBlockedStatus, preparation, controlSelector } from './access.mjs';
import { canSaveDisplayedScreen, saveDisplayedScreen } from './screenshot.mjs';

export function bindManualControls(ui, { preview, renderFrame, message, refreshLibrary }) {
  const { $, api, state } = ui;
  const { busy, markFrame, requireReview, showRefresh } = preview;

  function coords(e) {
    const r = $('screen').getBoundingClientRect(),
      clamp = (x) => Math.min(1, Math.max(0, x));
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  }
  $('screen').onpointerdown = (e) => {
    if (!canAct(ui) || e.button !== 0) return;
    ui.gesture = {
      id: ui.selected,
      observation: state().frame.observationId ?? state().frame.gestureObservationId,
      from: coords(e),
      pointer: e.pointerId,
    };
    $('screen').setPointerCapture(e.pointerId);
  };
  $('screen').onpointercancel = () => {
    ui.gesture = null;
  };
  $('screen').onpointerup = (e) => {
    const g = ui.gesture;
    ui.gesture = null;
    if (
      !g ||
      g.pointer !== e.pointerId ||
      g.id !== ui.selected ||
      !canAct(ui) ||
      g.observation !== (state().frame.observationId ?? state().frame.gestureObservationId)
    )
      return;
    const p = coords(e),
      s = state(),
      f = s.frame;
    if (ui.mode === 'swipe') {
      if (Math.hypot(p.x - g.from.x, p.y - g.from.y) > 0.025)
        action({ action: 'swipe', fromX: g.from.x, fromY: g.from.y, toX: p.x, toY: p.y });
      return;
    }
    const x = p.x * f.actionWidth,
      y = p.y * f.actionHeight;
    const hits = f.controls
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => {
        const b = c.bounds;
        return (
          c.enabled &&
          !c.secret &&
          (c.id || c.labels.length || c.focusOnly) &&
          x >= b.x &&
          x < b.x + b.width &&
          y >= b.y &&
          y < b.y + b.height
        );
      })
      .sort((a, b) => a.c.bounds.width * a.c.bounds.height - b.c.bounds.width * b.c.bounds.height);
    s.point = p;
    s.hit = hits[0]?.i ?? null;
    renderFrame();
  };
  $('control').onchange = () => {
    const s = state();
    s.hit = $('control').value === '' ? null : Number($('control').value);
    s.point = null;
    renderFrame();
  };
  $('select-mode').onclick = () => {
    ui.mode = 'select';
    renderFrame();
  };
  $('swipe-mode').onclick = () => {
    ui.mode = 'swipe';
    renderFrame();
  };

  function selector(c) {
    if (!c) return {};
    return controlSelector(state().frame.controls, c) ??
      (c.id ? { id: c.id, role: c.role } : { label: c.labels[0], role: c.role });
  }

  async function action(raw, systemKey = false) {
    const id = ui.selected, preparing = raw.action === 'ensureDeviceReady';
    let observation;
    if (systemKey) {
      if (!canUseSystemKeys(ui) || ui.gesture || ui.live?.touching) return;
    } else if (preparing) {
      if (!preparation(state()) || $('prepare-device').disabled) return;
    } else {
      observation = actionObservation(ui, raw.action);
      if (!observation) return;
    }
    await busy(id, async (s) => {
      let r;
      try {
        // Prefer a stable control selector for recorded manual taps.
        const chatId = !preparing && s.recordManual && ui.workspaceMode === 'chat' && s.chat?.id;
        if (raw.action === 'tap' && chatId && s.hit !== null && !s.frame.controls[s.hit].focusOnly) {
          const loc = selector(s.frame.controls[s.hit]);
          const hits = s.frame.controls.filter(
            (n) => n.role === loc.role && (loc.id ? n.id === loc.id : n.labels.includes(loc.label)),
          );
          if (loc.within || hits.length === 1) raw = { action: 'tap', ...loc };
        }
        const send = (...args) => api.action(id, raw, observation, chatId || undefined, chatId ? s.chat.revision : undefined, ...args);
        const skill = !preparing && ui.recorder?.recording(id);
        if (systemKey) message(id, () => t('quickPending', { action: nice(raw.action) }), 'info');
        r = await (skill ? ui.recorder.capture(id, send) : send());
        if (systemKey) message(id, '');
        if (['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(r.result.reason)) {
          if (!r.unconfirmed) requireReview(id);
          if (preparing) {
            message(id, () => withDetail(describe(r.result.reason), t('refreshToControl')), 'warning');
            return;
          }
          showRefresh(id, r);
          const captureError = r.captureError;
          if (captureError) message(id, () => withDetail(t('captureFailed'), describe(captureError)), 'warning');
          else if (!s.notice && !s.pendingActions.length) message(id, () => t('outcomeRefreshed'), 'warning');
          return;
        }
        if (r.result.status === 'failed' || (preparing && r.result.status !== 'succeeded') ||
            (r.result.status === 'cancelled' && r.result.reason !== 'STALE_OBSERVATION')) {
          markFrame(id, r.frame || null);
          applyBlockedStatus(s, r.result.reason, r.frame);
          const reason = r.result.reason;
          message(id, () => preparing && (!reason || reason === 'DEVICE_LOCKED')
            ? t('prepareIncomplete') : describe(reason), 'warning');
          return;
        }
        if (r.result.status === 'cancelled' && r.result.reason === 'STALE_OBSERVATION') {
          markFrame(id, r.frame || null);
          const refreshed = !!r.frame;
          const captureError = r.captureError;
          message(
            id,
            () => refreshed
              ? t('staleTapRefreshed')
              : withDetail(t('staleTapRefreshFailed'), describe(captureError)),
            'warning',
          );
          return;
        }
        if (chatId) {
          await refreshLibrary(id, r.chatId || chatId);
        }
        if (skill && systemKey && !ui.live?.streaming && ui.selected === id && !r.frame && !r.captureError) {
          // Skill receipts for system keys have no attached screenshot.
          markFrame(id, null);
          await preview.refreshFrame(id);
          return;
        }
      } catch (e) {
        applyBlockedStatus(s, e.message);
        if (
          [
            'STALE_OBSERVATION',
            'INPUT_TARGET_CHANGED',
            'INPUT_FOCUS_UNCONFIRMED',
            'INPUT_NOT_VERIFIED',
          ].includes(e.message)
        )
          markFrame(id, null);
        throw e;
      }
      if (raw.action === 'input' && ui.selected === id) $('text').value = '';
      markFrame(id, r.frame || null);
      const { result: { commentPanelClosed }, captureError } = r;
      if (preparing) {
        if (captureError) message(id, () => withDetail(t('refreshFailed'), describe(captureError)), 'warning');
        else if (s.blockedReason === 'DEVICE_LOCKED') message(id, () => t('prepareIncomplete'), 'warning');
        else if (!r.frame?.blockedReason && !r.frame?.observationId && !r.frame?.gestureObservationId && !r.frame?.backObservationId)
          message(id, () => t('refreshToControl'), 'warning');
        else if (!s.blockedReason) message(id, () => t('deviceReady'), 'success');
        return;
      }
      const actionName = raw.action;
      message(id, () => {
        const confirmed = commentPanelClosed ? t('commentPanelClosed') :
          actionName === 'recentApps' ? t('recentsSent') : t('actionExecuted', { action: nice(actionName) });
        const detail = captureError ? withDetail(t('refreshFailed'), describe(captureError)) : '';
        return withDetail(confirmed, detail);
      }, captureError ? 'warning' : 'success');
    });
  }

  $('prepare-device').onclick = () => action({ action: 'ensureDeviceReady' });
  for (const [id, key] of [
    ['quick-keyboard', 'dismissKeyboard'], ['quick-recents', 'recentApps'],
    ['quick-home', 'goHome'], ['quick-back', 'back'],
  ]) {
    $(id).onclick = async () => {
      if ($(id).disabled || !canUseSystemKeys(ui) || ui.live?.touching || ui.gesture) return;
      // iOS requires the uniquely identified navigation control from a
      // paused observation. Never emulate Back with an unguarded tap.
      if (key === 'back' && ui.devices.find(item => item.id === ui.selected)?.platform === 'ios')
        return $('back').onclick();
      $(id).setAttribute('aria-busy', 'true');
      try { await action({ action: key }, true); }
      finally { $(id).setAttribute('aria-busy', 'false'); }
    };
  }
  $('quick-screenshot').onclick = () => {
    if ($('quick-screenshot').disabled || !canSaveDisplayedScreen(ui) || ui.gesture || ui.live?.touching) return;
    const id = ui.selected;
    return busy(id, async () => {
      if (await saveDisplayedScreen(ui)) message(id, () => t('screenshotSaved'), 'success');
    });
  };
  $('tap').onclick = () => {
    if (!actionObservation(ui, 'tap')) return;
    const s = state();
    const target = s.frame.controls?.[s.hit];
    if (!s.point && (!target || target.focusOnly)) return;
    return action({ action: 'tap', ...(s.point ? s.point : selector(target)) });
  };
  $('back').onclick = () => {
    if (!actionObservation(ui, 'back')) return;
    const s = state();
    let loc = {};
    if (ui.devices.find((t) => t.id === ui.selected)?.platform === 'ios') {
      const c = s.frame.controls[s.hit];
      // Older services marked every button in a navigation bar as Back.
      const choices = s.frame.controls.filter(node =>
        node.navigation && node.enabled && !node.secret && node.clickable !== false &&
        /^(?:BackButton|Back|返回|Cancel|取消)$/i.test((node.labels[0] || node.id || '').trim()));
      const target = c ? (choices.includes(c) ? c : null) : choices.length === 1 ? choices[0] : null;
      if (!target) {
        message(ui.selected, () => t('selectBackControl'), 'warning');
        return;
      }
      loc = selector(target);
    }
    return action({ action: 'back', ...loc });
  };
  $('input').onclick = () => {
    if (!actionObservation(ui, 'input') || !$('text').value) return;
    const s = state(),
      c = s.frame.controls?.[s.hit];
    return action({ action: 'input', ...selector(c), text: $('text').value });
  };
  $('text').oninput = () => renderButtons(ui);
}
