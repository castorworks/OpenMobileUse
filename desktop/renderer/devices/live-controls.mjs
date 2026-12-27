import { t, describe } from '../i18n/index.mjs';
import { applyBlockedStatus, blockedScreens } from './access.mjs';
import { bindLiveKeyboard } from './live-keyboard.mjs';

// Coordinates are relative to the displayed picture, excluding the monitor's
// padding. The service checks the decoded dimensions against the touch area.
function point(event, rect) {
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1)
    return { x, y };
}

function swipe(from, to) {
  return { action: 'swipe', fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
}

function isDrag(press, event) {
  const { from, rect } = press;
  return Math.hypot(event.clientX - rect.left - from.x * rect.width,
    event.clientY - rect.top - from.y * rect.height) >= 5;
}

export function bindLiveControls(ui, { preview, renderFrame, message, refreshLibrary, current, canInput }) {
  const { $, state, api } = ui;
  const canvas = $('live-screen');
  let press, lastWheel = -Infinity;

  function nativeTouch() {
    const stream = current();
    // Pointer input targets the live surface, including when Android has no control tree.
    return !!(stream?.nativeTouch && stream.format === 'h264' && !state().blockedReason &&
      typeof api.liveTouch === 'function' &&
      ui.devices.some(item => item.id === stream.device && ['android', 'harmony'].includes(item.platform)));
  }

  function clipboard() {
    const { diagnostic } = state();
    return !!(current()?.clipboard && nativeTouch() && !diagnostic?.visualFallback && diagnostic?.controllable !== false &&
      typeof api.liveClipboard === 'function');
  }

  function keyboard() {
    return !!(current()?.keyboard && clipboard() && typeof api.liveKeyboard === 'function');
  }

  function ready() {
    const stream = current(), s = state(), device = ui.devices.find(item => item.id === ui.selected);
    // A previous capture can still say locked after the user has unlocked
    // the phone. Live commands check the lock again without waking the phone.
    return !!(canInput() && stream?.displayedFrame && !stream.controlsUnavailable && stream.device === ui.selected &&
      canvas.width && canvas.height && device?.available && !device.busy && !device.needsReview &&
      ui.model?.connectionStatus === 'online' && !s.active && !s.busy && !s.watchError &&
      !s.reviewAfterRun && !s.pendingActions.length &&
      !(s.recordManual && s.loadingChat && s.libraryVersion !== s.liveLibraryVersion) &&
      (device.platform === 'android' || s.diagnostic?.controllable !== false || s.blockedReason));
  }

  function review(id, s, reason) {
    if (!['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(reason)) return false;
    s.reviewAfterRun = 'review';
    preview.requireReview(id);
    message(id, () => t('outcomeRefreshing'), 'warning');
    if (id === ui.selected && !s.busy && !s.active) void preview.refresh(id);
    return true;
  }

  function act(step) {
    const stream = current(), id = stream.device;
    const format = stream.format;
    if (step.action === 'back' && ui.devices.find(item => item.id === id)?.platform === 'ios') {
      message(id, () => t('liveIosBack'), 'info');
      return;
    }
    // Use the same per-device busy flag and recording revision as the paused
    // controls. Never queue or replay an input on a different stream.
    return preview.busy(id, async s => {
      const chat = s.recordManual && ui.workspaceMode === 'chat' && s.chat;
      preview.markFrame(id, null);
      try {
        const send = (...args) => api.liveAction(id, stream.id, step, canvas.width, canvas.height,
          chat?.id, chat?.revision, stream.displayedFrame, ...args);
        const { result, chatId } = await (ui.recorder?.recording(id)
          ? ui.recorder.capture(id, send, step.action === 'tap' ? canvas : undefined) : send());
        if (result.status !== 'succeeded') throw Error(result.reason || 'LIVE_ACTION_FAILED');
        // A direct gesture provides no new information about the control tree.
        if (!result.directInput) {
          s.blockedReason = undefined;
          s.diagnostic = { controllable: true, visualFallback: result.visualFallback === true };
        }
        if (chat) {
          await refreshLibrary(id, chatId || chat.id);
        }
      } catch (error) {
        if (review(id, s, error.message)) return;
        if (error.message === 'STALE_OBSERVATION' && current() === stream && stream.format !== format) {
          message(id, () => t('livePreviewChanged'), 'warning');
          return;
        }
        if (error.message === 'LIVE_CONTROL_UNAVAILABLE') stream.controlsUnavailable = true;
        applyBlockedStatus(s, error.message);
        throw error;
      }
    });
  }

  function refreshRecording(id, s, chatId, revision) {
    if (!chatId || s.chat?.id !== chatId) return;
    if (revision) s.chat.revision = revision;
    // Keep taps in a burst independent of the history reload. A user-initiated
    // chat switch still blocks recording until its own request has finished.
    clearTimeout(s.liveRecordingTimer);
    s.liveRecordingTimer = setTimeout(async () => {
      if (ui.states.get(id) !== s || s.chat?.id !== chatId || s.active || s.busy ||
          (s.loadingChat && s.liveLibraryVersion !== s.libraryVersion)) return;
      const request = refreshLibrary(id, chatId);
      const version = s.libraryVersion;
      s.liveLibraryVersion = version;
      await request;
      if (s.liveLibraryVersion === version) s.liveLibraryVersion = undefined;
    }, 300);
  }

  // Send immediately even if an earlier phase is awaiting its reply. The main
  // process orders input, coalesces movement and owns transport cleanup.
  async function touch(held, phase, at = held.last) {
    held.last = at;
    const { stream, gestureId, width, height, s } = held, id = stream.device;
    const input = { gestureId, phase, ...at, width, height, frame: stream.displayedFrame };
    const elapsed = phase === 'up' && held.ticket ? Math.round(performance.now() - held.started) : 0;
    if (phase === 'down' && held.ticket) input.recordSkill = true;
    if (phase === 'down' && held.chatId) {
      input.conversationId = held.chatId;
      input.revision = held.revision;
    }
    let result;
    try {
      result = await api.liveTouch(id, stream.id, input);
    } catch (error) {
      held.ticket?.cancel(error.message);
      if (held.failed || ui.states.get(id) !== s) return;
      held.failed = true;
      const cancelled = held.cancelled;
      if (press === held) {
        if (phase === 'move') cancel();
        else release();
      }
      if (review(id, s, error.message) || cancelled || current() !== stream) return;
      if (error.message === 'NATIVE_TOUCH_UNAVAILABLE') stream.nativeTouch = false;
      if (error.message === 'LIVE_CONTROL_UNAVAILABLE') stream.controlsUnavailable = true;
      applyBlockedStatus(s, error.message);
      message(id, () => describe(error.message));
      renderFrame();
      return;
    }
    if (phase !== 'up' || held.failed) return;
    if (held.ticket) {
      const { from } = held;
      if (blockedScreens.has(result?.recordingError)) {
        held.ticket.cancel(result.recordingError);
        applyBlockedStatus(s, result.recordingError);
      } else if (held.dragged && from.x === at.x && from.y === at.y) {
        held.ticket.cancel('TOUCH_RECORDING_UNAVAILABLE');
      } else {
        const step = held.dragged
          ? { ...swipe(from, at), durationMs: Math.max(1, Math.min(10000, elapsed)) }
          : { action: elapsed >= 500 ? 'longPress' : 'tap', ...from };
        held.ticket.confirm(step, result);
      }
    }
    if (ui.states.get(id) !== s) return;
    if (result?.recorded) refreshRecording(id, s, result.chatId || held.chatId, result.revision);
    if (result?.recordingError) message(id, () => describe(result.recordingError), 'warning');
    else if (held.notice && held.notice === s.notice) message(id, '');
  }

  function startTouch(held) {
    const s = state(), chat = s.recordManual && ui.workspaceMode === 'chat' && s.chat;
    // Invalidating a screenshot can rerender the layout and cancel a press.
    // Assign an id only when we are actually about to send DOWN.
    if (s.frame) preview.markFrame(held.stream.device, null);
    if (press !== held) return;
    Object.assign(held, { s, gestureId: crypto.randomUUID(), width: canvas.width, height: canvas.height,
      chatId: chat?.id, revision: chat?.revision, notice: s.notice });
    const id = held.stream.device;
    if (ui.recorder?.recording(id)) held.ticket = ui.recorder.startNative(id);
    const down = touch(held, 'down', held.from);
    if (!held.wheel) held.ticket?.freeze(canvas);
    return down;
  }

  function release() {
    const held = press;
    press = undefined;
    clearTimeout(held?.timer);
    if (held?.pointer !== undefined && canvas.hasPointerCapture?.(held.pointer))
      canvas.releasePointerCapture(held.pointer);
    return held;
  }

  function cancel() {
    const held = release();
    if (!held?.gestureId) return;
    held.cancelled = true;
    held.ticket?.cancel();
    return touch(held, 'cancel');
  }

  function valid(held) {
    if (current() !== held.stream || !ready() || (held.gestureId && !nativeTouch())) return false;
    const rect = canvas.getBoundingClientRect();
    return ['left', 'top', 'width', 'height'].every(key => rect[key] === held.rect[key]);
  }

  // Bind only to the phone surface. The composer, dialogs and selected
  // desktop text retain normal OS editing shortcuts.
  canvas.onkeydown = event => {
    if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey ||
        !!event.ctrlKey === !!event.metaKey || !clipboard() || !ready() || press) return;
    const key = event.key.toLowerCase();
    if (key !== 'c' && key !== 'v') return;
    event.preventDefault();
    if (event.repeat) return;
    const stream = current(), id = stream.device, action = key === 'c' ? 'copy' : 'paste';
    const input = { action, frame: stream.displayedFrame, width: canvas.width, height: canvas.height };
    return preview.busy(id, async s => {
      if (s.frame) preview.markFrame(id, null);
      const record = action === 'paste' ? ui.recorder?.startInput(id, stream.id) : undefined;
      if (record) input.recordSkill = true;
      try {
        const reply = await api.liveClipboard(id, stream.id, input);
        record?.confirm(reply?.text);
        if (stream === current()) message(id, () => t(action === 'copy' ? 'phoneCopied' : 'phonePasteSent'), 'success');
      } catch (error) {
        record?.cancel(error.message);
        if (review(id, s, error.message) || stream !== current()) return;
        applyBlockedStatus(s, error.message);
        throw error;
      }
    });
  };
  const typing = bindLiveKeyboard($('live-keyboard'), {
    available: keyboard, ready: () => ready() && !press, shortcut: canvas.onkeydown,
    async send(command) {
      const stream = current(), id = stream.device, s = state();
      const input = { ...command, frame: stream.displayedFrame, width: canvas.width, height: canvas.height };
      if (s.frame) preview.markFrame(id, null);
      const record = ui.recorder?.startInput(id, stream.id, command.key);
      // The main process orders keystrokes with the tap. A per-keystroke
      // busy flag here would lose characters during rapid typing.
      try {
        await api.liveKeyboard(id, stream.id, input);
        record?.confirm(command.text);
      } catch (error) {
        record?.cancel(error.message);
        if (current() !== stream || review(id, s, error.message)) return;
        applyBlockedStatus(s, error.message);
        message(id, () => describe(error.message));
        renderFrame();
      }
    },
  });
  canvas.onfocus = () => typing.focus();
  canvas.oncontextmenu = event => event.preventDefault();
  canvas.onpointerdown = event => {
    if (press?.wheel) cancel();
    if (press || event.isPrimary === false || !ready() || ![0, 2].includes(event.button)) return cancel();
    const rect = canvas.getBoundingClientRect(), from = point(event, rect);
    if (!from) return;
    if (keyboard()) typing.focus(event);
    else if (clipboard()) canvas.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    press = { stream: current(), from, rect, pointer: event.pointerId, button: event.button, started: performance.now(),
      back: event.button === 2 || event.ctrlKey };
    if (!press.back && nativeTouch()) return startTouch(press);
  };
  canvas.onpointermove = event => {
    if (!press || press.wheel || press.pointer !== event.pointerId) return;
    const to = point(event, press.rect);
    if (!to || event.buttons === 0 || !valid(press)) return cancel();
    if (isDrag(press, event)) press.dragged = true;
    if (press.gestureId) return touch(press, 'move', to);
  };
  canvas.onpointercancel = canvas.onlostpointercapture = canvas.onpointerleave = event => {
    if (press && !press.wheel && (!event || event.pointerId === press.pointer)) return cancel();
  };
  canvas.onpointerup = event => {
    const held = press;
    if (!held || held.wheel) return;
    const from = held.from, to = point(event, held.rect);
    if (!to || held.pointer !== event.pointerId || held.button !== event.button || !valid(held)) return cancel();
    release();
    if (held.gestureId) {
      if (isDrag(held, event)) held.dragged = true;
      return touch(held, 'up', to);
    }
    if (isDrag(held, event)) return held.back ? undefined : act(swipe(from, to));
    if (!held.dragged && !held.back && ui.recorder?.recording(held.stream.device) &&
        performance.now() - held.started >= 500) return act({ action: 'longPress', ...to });
    // A cancelled drag that returns to its origin must not turn into a tap.
    if (!held.dragged) return act(held.back ? { action: 'back' } : { action: 'tap', ...to });
  };

  function wheelTouch(held, to) {
    let step = 0;
    const move = () => {
      if (press !== held) return;
      if (!valid(held)) return cancel();
      if (++step === 6) {
        release();
        return touch(held, 'up', to);
      }
      held.timer = setTimeout(move, 20);
      return touch(held, 'move', { x: to.x, y: held.from.y + (to.y - held.from.y) * step / 5 });
    };
    held.timer = setTimeout(move, 20);
    return startTouch(held);
  }

  canvas.onwheel = event => {
    if (event.ctrlKey || event.metaKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    // A single trackpad gesture produces a train of momentum events. Drop
    // the tail, including events received while the phone is busy.
    const now = performance.now(), gap = now - lastWheel;
    lastWheel = now;
    if (press || gap < 180 || !ready()) return;
    const rect = canvas.getBoundingClientRect(), cursor = point(event, rect);
    if (!cursor) return;
    const x = Math.max(0.1, Math.min(0.9, cursor.x));
    const shift = event.deltaY > 0 ? 0.2 : -0.2;
    const from = { x, y: 0.5 + shift }, to = { x, y: 0.5 - shift };
    if (!nativeTouch()) return act(swipe(from, to));
    press = { stream: current(), from, rect, wheel: true, dragged: true, started: performance.now() };
    return wheelTouch(press, to);
  };
  return {
    cancel, nativeTouch, clipboard, keyboard,
    get touching() { return !!press; },
    cancelTouch() { if (press?.gestureId) cancel(); },
    sync() {
      const enabled = ready(), shortcuts = clipboard();
      typing.sync();
      canvas.tabIndex = shortcuts ? 0 : -1;
      if (shortcuts) canvas.setAttribute('aria-keyshortcuts', 'Control+C Control+V Meta+C Meta+V');
      else canvas.removeAttribute('aria-keyshortcuts');
      canvas.setAttribute('aria-disabled', String(!enabled));
      canvas.setAttribute('aria-busy', String(!!state().busy));
      if (!enabled || (press && !valid(press))) cancel();
      return enabled;
    },
  };
}
