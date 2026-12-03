'use strict';
const $ = (id) => document.getElementById(id);
const api = window.omu;
const states = new Map();
let devices = [],
  selected = '',
  gesture = null,
  model,
  mode = 'select',
  scanPending,
  scanErrors = {},
  androidSetup,
  androidPreparing = false,
  androidScanTimer;
let workspaceMode = 'chat',
  scripts = [],
  scriptsVersion = 0,
  managedScript = null;
const runActive = (run) => ['queued', 'starting', 'running', 'cancelling'].includes(run?.status);
function state(id = selected) {
  if (!states.has(id))
    states.set(id, {
      history: [],
      chats: [],
      chat: null,
      draft: '',
      libraryVersion: 0,
      loadingChat: false,
      recordManual: false,
      frame: null,
      hit: null,
      point: null,
      busy: false,
      active: null,
      current: null,
      notice: '',
      pendingActions: [],
      reviewAfterRun: false,
      diagnostic: null,
    });
  return states.get(id);
}
function element(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function label(device) {
  const title = device.platform === 'android' && device.connection === 'emulator' ? t('androidEmulator') : device.model;
  return devices.some(
    (other) => other.id !== device.id && other.model === device.model && other.platform === device.platform,
  )
    ? title + ' · ' + device.id.slice(-5)
    : title;
}
function renderDevices() {
  $('devices').replaceChildren(
    ...devices.map((device) => {
      const b = element('button', undefined, 'device' + (device.available ? ' online' : ''));
      const s = state(device.id);
      const status = s.active
        ? 'running'
        : !device.available
          ? 'offline'
          : s.diagnostic?.controllable === false
            ? 'warning'
            : s.frame
              ? 'ready'
              : 'discovered';
      b.dataset.state = status;
      b.dataset.device = device.id;
      b.setAttribute('aria-current', String(device.id === selected));
      b.title = device.id;
      const connection = device.platform === 'android' && device.connection === 'unknown' ? '' : device.connection;
      const wrap = element('span');
      wrap.append(
        element('strong', label(device)),
        element(
          'small',
          (device.connection === 'emulator'
            ? t('emulator')
            : [
                device.platform === 'harmony' ? t('harmony') : nice(device.platform),
                connection === 'network' ? t('network') : (connection || '').toUpperCase(),
              ]
                .filter(Boolean)
                .join(' · ')) +
            ' · ' +
            {
              running: t('running'),
              offline: t(
                ['unauthorized', 'offline'].includes(device.state) ? device.state : 'unavailable',
              ),
              warning: t('probeFailed'),
              ready: t('ready'),
              discovered: t('discovered'),
            }[status],
        ),
      );
      b.append(element('span', undefined, 'device-symbol'), wrap, element('i'));
      b.onclick = () => selectDevice(device);
      return b;
    }),
  );
}
function updateAndroidSetupButton() {
  const button = $('prepare-android');
  button.hidden = !androidSetup?.supported || (!androidSetup.missing.length && !androidPreparing);
  button.disabled = androidPreparing;
  button.textContent = androidPreparing ? t('preparingAndroid') : t('prepareAndroid');
}
function scan() {
  scanPending ??= scanDevices().finally(() => {
    scanPending = undefined;
    $('scan').disabled = androidPreparing;
  });
  return scanPending;
}
async function scanDevices() {
  $('scan').disabled = true;
  try {
    const r = await api.devices();
    const previous = devices.find((t) => t.id === selected);
    devices = r.devices;
    scanErrors = r.scanErrors ?? {};
    androidSetup = r.androidSetup;
    if (model) model.modelProfiles = r.modelProfiles || [];
    if (selected && !devices.some((t) => t.id === selected) && !state().active) selected = '';
    const androidDevices = devices.filter((t) => t.platform === 'android');
    if (!androidPreparing) {
      if (androidSetup?.supported && androidSetup.missing.length) {
        setStatus('scan-status', () => t('androidComponentsMissing'));
      } else if (
        r.unavailable.includes('android') && (previous ? previous.platform === 'android' : !devices.length)
      ) {
        setStatus('scan-status', () => t('androidScanUnavailable'));
      } else if (
        previous?.platform === 'android' &&
        previous.connection !== 'emulator' &&
        !androidDevices.some((t) => t.id === previous.id)
      ) {
        setStatus('scan-status', () => t(previous.connection === 'usb' ? 'usbDeviceLost' : 'networkDeviceLost'));
      } else if (androidDevices.some((t) => t.state === 'unauthorized')) {
        setStatus('scan-status', () => t('androidAuthorize'));
      } else if (androidDevices.some((t) => t.state === 'offline')) {
        setStatus('scan-status', () => t('androidOffline'));
      } else {
        setStatus('scan-status', devices.length ? '' : () => t('noDevices'));
      }
    }
    updateAndroidSetupButton();
    render();
    const online = devices.filter((t) => t.available);
    if (!selected && online.length === 1 &&
        (online[0].platform !== 'android' || !androidSetup?.missing.length))
      await selectDevice(online[0]);
  } catch (error) {
    if (!androidPreparing) setStatus('scan-status', () => describe(error.message));
  }
}
async function rescanAndroid() {
  clearTimeout(androidScanTimer);
  const deadline = Date.now() + 60000;
  const check = async () => {
    if (androidPreparing) return;
    const previous = selected;
    await scanPending;
    await scan();
    if (devices.some((t) => t.platform === 'android' && t.available)) {
      if (previous && previous === selected && devices.find((t) => t.id === selected)?.platform === 'android' && !state().frame)
        await refresh();
    } else if (Date.now() < deadline && androidSetup?.missing.length === 0) {
      androidScanTimer = setTimeout(check, 1500);
    }
  };
  await check();
}
async function prepareAndroid() {
  if (androidPreparing) return;
  androidPreparing = true;
  clearTimeout(androidScanTimer);
  updateAndroidSetupButton();
  $('scan').disabled = true;
  setStatus('scan-status', () => t('checkingAndroidTools'));
  try {
    await api.platformSetup('android');
  } catch (e) {
    const detail = () => describe(e.message);
    setStatus('scan-status', detail);
    feedback('settings-status', detail, 'error');
    return;
  } finally {
    androidPreparing = false;
    updateAndroidSetupButton();
    $('scan').disabled = !!scanPending;
  }
  await rescanAndroid();
  feedback('settings-status', () => t('androidReady'), 'info');
  if ($('dialog').open && !$('model-content').hidden) await showPlatformTools();
}
function markFrame(id, frame) {
  const s = state(id);
  s.frame = frame;
  if (frame?.observationId || frame?.gestureObservationId) s.diagnostic = { controllable: true };
  s.hit = null;
  s.point = null;
  if (id === selected) renderFrame();
}
async function selectDevice(t) {
  selected = t.id;
  gesture = null;
  mode = 'select';
  $('text').value = '';
  render();
  const s = state(t.id);
  const chats = refreshLibrary(t.id, s.chat?.id);
  const history = api
    .history(t.id, true)
    .then((data) => {
      s.history = data.history;
      if (runActive(data.current)) {
        s.active = data.current;
        if (s.active.mode === 'chat' && s.chat?.id !== s.active.chatId)
          refreshLibrary(t.id, s.active.chatId);
      }
      if (!s.current) s.current = s.active?.mode === 'script' ? s.active : s.history[0];
      if (selected === t.id) render();
    })
    .catch((e) => message(t.id, () => describe(e.message)));
  await history;
  if (!s.busy && !s.active && t.available && !t.busy) await refresh(t.id);
  await chats;
}
function message(id, value, tone = 'error') {
  state(id).notice = value || '';
  state(id).noticeTone = tone;
  if (id === selected) renderNotice();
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
function withDetail(message, detail) {
  return detail ? message + (displayLanguage === 'en' ? ' ' : '') + detail : message;
}
function renderNotice() {
  const s = state();
  const count = selected ? s.pendingActions.length : 0;
  const pending = count ? counted('pendingActions', count) : '';
  const note = selected ? resolveText(s.notice) || pending : '';
  $('notice').hidden = !note;
  feedback('notice', note, (s.notice ? s.noticeTone : count ? 'warning' : 'info') || 'info');
}
function canAct() {
  const s = state(),
    t = devices.find((x) => x.id === selected);
  return !!(
    s.frame &&
    displayedFrame === s.frame &&
    t?.available &&
    model?.connectionStatus !== 'offline' && model?.connectionStatus !== 'connecting' &&
    !t.needsReview &&
    !s.busy &&
    !s.active &&
    (s.frame.observationId || s.frame.gestureObservationId)
  );
}
function renderButtons() {
  const s = state(),
    device = devices.find((x) => x.id === selected),
    enabled = canAct(),
    free = device?.available && !s.busy && !s.active && !['offline', 'connecting'].includes(model?.connectionStatus),
    writable = free && !device.needsReview,
    stopping = s.stopping || s.active?.status === 'cancelling';
  $('diagnose').disabled = !device || s.busy || !!s.active;
  $('refresh').disabled = !free;
  $('tap').disabled = !enabled || (!s.point && s.hit === null);
  $('back').disabled = !enabled || !s.frame.observationId;
  $('input').disabled = !enabled || !s.frame.observationId || !$('text').value;
  $('text').disabled = !enabled || !s.frame.observationId;
  $('control').disabled = !enabled;
  $('select-mode').disabled = !enabled;
  $('swipe-mode').disabled = !enabled;
  $('select-mode').setAttribute('aria-pressed', String(mode === 'select'));
  $('swipe-mode').setAttribute('aria-pressed', String(mode === 'swipe'));
  $('start').hidden = !!s.active;
  $('chat-stop').hidden = !s.active;
  $('stop').hidden = !s.active || s.active.mode === 'chat';
  $('start').disabled = !writable || s.loadingChat || !s.draft.trim();
  $('open-recording').disabled = s.loadingChat || !!s.active;
  $('new-chat').disabled = !selected || !free || s.loadingChat;
  $('chats').disabled = !selected || !free || s.loadingChat;
  $('prompt').disabled = !device?.available;
  $('manual-record').disabled = !free;
  if (workspaceMode === 'script') {
    $('script-target').textContent = device?.available
      ? t('runTarget', { device: label(device) })
      : t('chooseScriptTarget');
    for (const button of $('script-list').querySelectorAll('[data-platforms]')) {
      const compatible = !!device && button.dataset.platforms.split(',').includes(device.platform);
      button.disabled = !writable || !compatible || button.dataset.archived === 'true';
      button.title = device && !compatible ? t('incompatibleTarget') : '';
    }
  }
  $('stop').disabled = !s.active || stopping;
  $('chat-stop').disabled = $('stop').disabled;
  $('chat-stop').textContent = stopping
    ? t('stopping')
    : s.active?.mode === 'script'
      ? t('stopScript')
      : t('stop');
  $('stop').textContent = stopping ? t('stopping') : t('stopTaskButton');
}
function render() {
  const device = devices.find((x) => x.id === selected);
  $('workspace-title').textContent = t(workspaceMode === 'chat' ? 'chat' : 'scriptLibrary');
  $('device-name').textContent = device ? label(device) : t('selectDevice');
  renderDevices();
  renderFrame();
  renderJournal();
  renderNotice();
  renderButtons();
  composer();
}
async function busy(id, fn) {
  const s = state(id);
  if (s.busy || s.active) return;
  s.busy = true;
  s.notice = '';
  if (id === selected) {
    renderButtons();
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
    if (id === selected) {
      render();
      if (s.reviewAfterRun && !s.active) void refresh(id);
    }
  }
}
function requireReview(id) {
  const device = devices.find(t => t.id === id);
  if (device) device.needsReview = true;
  markFrame(id, null);
}
function showRefresh(id, { frame, unconfirmed, reviewError }) {
  const device = devices.find(t => t.id === id);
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
function refresh(id = selected) {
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
let drawnFrame, displayedFrame;
new ResizeObserver(fit).observe($('canvas'));
$('shot').onload = () => {
  displayedFrame = drawnFrame;
  fit();
  renderButtons();
};
function renderFrame() {
  const s = state(),
    f = s.frame;
  $('no-frame').hidden = !!f;
  $('screen').hidden = !f;
  $('empty-label').textContent = !selected
    ? t('selectDeviceForFrame')
    : s.busy
      ? t('readingScreen')
      : t('refreshForFrame');
  if (f !== drawnFrame) {
    drawnFrame = f;
    displayedFrame = null;
    if (f) $('shot').src = f.image;
    else $('shot').removeAttribute('src');
    const list = [new Option('', '')];
    for (const [i, c] of (f?.controls || []).entries()) {
      if (c.enabled && !c.secret && (c.id || c.labels.length)) {
        const card = c.cardSelector;
        const position = card?.cardX === undefined ? '' : `(${Math.round(card.cardX * 100)}%, ${Math.round(card.cardY * 100)}%)`;
        const title = [c.labels[0] || c.id, card?.within, position, c.role.split('.').pop()];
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
  $('manual-hint').textContent = s.active
    ? t('showingLatestFrame')
    : mode === 'swipe'
      ? t('swipeInstructions')
      : control
        ? control.id || control.role
        : s.point
          ? t('tapInstructions')
          : '';
  renderButtons();
}
function coords(e) {
  const r = $('screen').getBoundingClientRect(),
    clamp = (x) => Math.min(1, Math.max(0, x));
  return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
}
$('screen').onpointerdown = (e) => {
  if (!canAct() || e.button !== 0) return;
  gesture = {
    id: selected,
    observation: state().frame.observationId ?? state().frame.gestureObservationId,
    from: coords(e),
    pointer: e.pointerId,
  };
  $('screen').setPointerCapture(e.pointerId);
};
$('screen').onpointercancel = () => {
  gesture = null;
};
$('screen').onpointerup = (e) => {
  const g = gesture;
  gesture = null;
  if (
    !g ||
    g.pointer !== e.pointerId ||
    g.id !== selected ||
    !canAct() ||
    g.observation !== (state().frame.observationId ?? state().frame.gestureObservationId)
  )
    return;
  const p = coords(e),
    s = state(),
    f = s.frame;
  if (mode === 'swipe') {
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
        (c.id || c.labels.length) &&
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
  mode = 'select';
  renderFrame();
};
$('swipe-mode').onclick = () => {
  mode = 'swipe';
  renderFrame();
};
function selector(c) {
  if (!c) return {};
  if (c.cardSelector?.within) return c.cardSelector;
  const peers = state().frame.controls.filter((node) => node.role === c.role);
  if (c.id && peers.filter((node) => node.id === c.id).length === 1) return { id: c.id, role: c.role };
  const uniqueLabel = c.labels.find(
    (label) => peers.filter((node) => node.labels.includes(label)).length === 1,
  );
  return uniqueLabel
    ? { label: uniqueLabel, role: c.role }
    : c.id
      ? { id: c.id, role: c.role }
      : { label: c.labels[0], role: c.role };
}
async function action(raw) {
  if (!canAct()) return;
  const id = selected,
    observation = state().frame.observationId ?? (['tap', 'swipe'].includes(raw.action) && state().frame.gestureObservationId);
  if (!observation) return;
  await busy(id, async (s) => {
    let r;
    try {
      // Prefer a stable control selector for recorded manual taps.
      const chatId = s.recordManual && workspaceMode === 'chat' && s.chat?.id;
      if (raw.action === 'tap' && chatId && s.hit !== null) {
        const loc = selector(s.frame.controls[s.hit]);
        const hits = s.frame.controls.filter(
          (n) => n.role === loc.role && (loc.id ? n.id === loc.id : n.labels.includes(loc.label)),
        );
        if (loc.within || hits.length === 1) raw = { action: 'tap', ...loc };
      }
      r = await api.action(id, raw, observation, chatId || undefined, chatId ? s.chat.revision : undefined);
      if (['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(r.result.reason)) {
        if (!r.unconfirmed) requireReview(id);
        showRefresh(id, r);
        const captureError = r.captureError;
        if (captureError) message(id, () => withDetail(t('captureFailed'), describe(captureError)), 'warning');
        else if (!s.notice && !s.pendingActions.length) message(id, () => t('outcomeRefreshed'), 'warning');
        return;
      }
      if (r.result.status === 'needs_review') {
        markFrame(id, r.frame || null);
        message(id, () => describe(r.result.reason), 'warning');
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
        if (workspaceMode === 'script') await refreshScripts();
      }
    } catch (e) {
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
    if (raw.action === 'input' && selected === id) $('text').value = '';
    markFrame(id, r.frame || null);
    const { result: { commentPanelClosed }, captureError } = r;
    const actionName = raw.action;
    message(id, () => {
      const confirmed = commentPanelClosed ? t('commentPanelClosed') : t('actionExecuted', { action: nice(actionName) });
      const detail = captureError ? withDetail(t('refreshFailed'), describe(captureError)) : '';
      return withDetail(confirmed, detail);
    }, captureError ? 'warning' : 'success');
  });
}
$('tap').onclick = () => {
  const s = state();
  action({ action: 'tap', ...(s.point ? s.point : selector(s.frame.controls[s.hit])) });
};
$('back').onclick = () => {
  const s = state();
  let loc = {};
  if (devices.find((t) => t.id === selected)?.platform === 'ios') {
    const c = s.frame.controls[s.hit];
    const choices = s.frame.controls.filter(
      (c) => c.navigation && c.enabled && (c.id || c.labels.length),
    );
    const target = c?.navigation ? c : choices.length === 1 ? choices[0] : null;
    if (!target) {
      message(selected, () => t('selectBackControl'), 'warning');
      return;
    }
    loc = selector(target);
  }
  action({ action: 'back', ...loc });
};
$('input').onclick = () => {
  const s = state(),
    c = s.frame.controls[s.hit];
  action({ action: 'input', ...selector(c), text: $('text').value });
};
$('text').oninput = renderButtons;
async function refreshLibrary(id, requested) {
  const s = state(id),
    version = ++s.libraryVersion;
  s.loadingChat = true;
  if (id === selected) renderButtons();
  try {
    const chats = await api.library(id);
    const chat =
      requested && chats.some((c) => c.id === requested) ? await api.conversation(id, requested) : null;
    if (version !== s.libraryVersion) return;
    s.chats = chats;
    s.chat = chat;
    if (chat?.turns.some((turn) => s.lastChatRun && turn.runId === s.lastChatRun.id))
      s.lastChatRun = null;
    if (id === selected) {
      drawChat();
      renderButtons();
    }
  } catch (e) {
    message(id, () => describe(e.message));
  } finally {
    if (version === s.libraryVersion) {
      s.loadingChat = false;
      if (id === selected) renderButtons();
    }
  }
}
function drawChat() {
  const s = state();
  const chat = s.chat;
  $('chats').replaceChildren(
    new Option(t('newChat'), ''),
    ...s.chats.map((c) => new Option(c.title + ' · ' + counted('stepCount', c.stepCount), c.id)),
  );
  $('chats').value = chat?.id || '';
  if ($('prompt').value !== s.draft) $('prompt').value = s.draft;
  const run = s.active?.mode === 'chat' ? s.active : s.lastChatRun;
  const turns = [...(chat?.turns || [])];
  if (run && (!chat || chat.id === run.chatId)) {
    const overlay = {
      runId: run.id,
      user: run.user || runTitle(run),
      events: run.events,
      started: run.started,
      ended: run.ended,
      activity: run.activity,
      status: run.status,
      reason: run.reason,
      assistant: run.result?.answer,
      replyRequested: run.result?.replyRequested,
      historyError: run.historyError || run.cleanupError,
    };
    const index = turns.findIndex((t) => t.runId === run.id);
    if (index < 0) turns.push(overlay);
    else turns[index] = { ...turns[index], ...overlay };
  }
  const stream = $('chat-stream'),
    transcript = $('transcript');
  const chatKey = selected + '/' + (chat?.id || run?.chatId || '');
  const changed = stream.dataset.chat !== chatKey;
  const follow = changed || stream.scrollHeight - stream.clientHeight - stream.scrollTop < 40;
  if (changed) transcript.replaceChildren();
  stream.dataset.chat = chatKey;
  for (const [i, saved] of turns.entries()) {
    const turn =
      runActive(saved) && (!s.active || saved.runId !== s.active.id)
        ? { ...saved, status: 'interrupted' }
        : saved;
    const key = turn.runId || String(i);
    let row = transcript.children[i];
    if (!row || row.dataset.key !== key) {
      const newRow = element('article', undefined, 'chat-turn');
      newRow.dataset.key = key;
      if (row) row.replaceWith(newRow);
      else transcript.append(newRow);
      row = newRow;
    }
    updateTurn(row, turn, i < turns.length - 1);
  }
  while (transcript.children.length > turns.length) transcript.lastChild.remove();
  $('chat-empty').hidden = !!turns.length;
  const last = turns.at(-1);
  $('prompt').placeholder = s.active
    ? t('draftNextMessage')
    : last?.replyRequested
      ? t('promptReply')
      : last
        ? t('continueChat')
        : t('prompt');
  $('chat-empty-hint').textContent = selected
    ? t('describeTask')
    : t('chooseDeviceToChat');
  if (follow) stream.scrollTop = stream.scrollHeight;
  $('open-recording').hidden = !chat?.recordingId || !chat.stepCount;
  $('open-recording').textContent = t('saveRecording', { steps: counted('stepCount', chat?.stepCount || 0) });
  $('manual-record-label').hidden = !chat?.id || workspaceMode !== 'chat';
  $('manual-record').checked = !!s.recordManual;
}
$('chats').onchange = () => {
  const s = state();
  s.draft = '';
  s.lastChatRun = null;
  s.recordManual = false;
  refreshLibrary(selected, $('chats').value);
};
$('new-chat').onclick = () => {
  const s = state();
  s.libraryVersion++;
  s.chat = null;
  s.lastChatRun = null;
  s.draft = '';
  s.recordManual = false;
  drawChat();
  renderButtons();
  $('prompt').focus();
};
$('manual-record').onchange = () => {
  state().recordManual = $('manual-record').checked;
};
$('prompt').oninput = () => {
  state().draft = $('prompt').value;
  renderButtons();
};
$('prompt').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  if (!$('start').disabled && !$('start').hidden) {
    e.preventDefault();
    $('start').click();
  }
};
function composer() {
  if (workspaceMode === 'chat') drawChat();
  $('model-line').textContent = model?.model || t('defaultModel');
  $('model-line').title = model?.endpoint || '';
}
function switchMode(value) {
  workspaceMode = value;
  const chatting = value === 'chat';
  $('chat-panel').hidden = !chatting;
  $('script-panel').hidden = chatting;
  $('script-journal').hidden = chatting;
  $('new-chat').hidden = !chatting;
  $('import-script').hidden = chatting;
  $(chatting ? 'chat-mode' : 'script-mode').setAttribute('aria-current', 'page');
  $(chatting ? 'script-mode' : 'chat-mode').removeAttribute('aria-current');
  $('manual-record-label').hidden = !chatting || !state().chat?.id;
  render();
}
$('chat-mode').onclick = () => switchMode('chat');
$('script-mode').onclick = () => {
  switchMode('script');
  refreshScripts();
};

const builtinScriptNames = {
  '145ff830-1c70-40f8-9373-e840e047d239': 'builtinBluetooth',
  'aafae2cd-e08b-46be-a005-9125b9e9b1e8': 'builtinSearch',
};
function scriptTitle(entry) {
  const key = entry.source === 'builtin' && builtinScriptNames[entry.id];
  return key ? t(key) : entry.title;
}
const runTitle = (run) => run.titleKey ? t(run.titleKey) : run.title;

function drawScripts() {
  const query = $('script-search').value.trim().toLocaleLowerCase();
  const rows = scripts
    .filter((entry) => [scriptTitle(entry), entry.title].some((title) => title.toLocaleLowerCase().includes(query)))
    .map((entry) => {
      const title = scriptTitle(entry);
      const row = element('article', undefined, 'script-row');
      row.dataset.id = entry.id;
      row.tabIndex = -1;
      const body = element('div', undefined, 'script-info');
      const platformText =
        entry.platforms.length === 3 ? t('allPlatforms') : entry.platforms.map(nice).join(' / ');
      const source = entry.source === 'builtin' ? t('builtin') : t('saved');
      const meta = [source, platformText, counted('stepCount', entry.stepCount)];
      if (entry.archived) meta.push(t('archived'));
      body.append(element('h3', title), element('p', meta.join(' · '), 'muted'));
      const run = element('button', t('run'), 'outline run-script');
      run.dataset.platforms = entry.platforms.join(',');
      run.dataset.archived = String(entry.archived);
      run.setAttribute('aria-label', t('runNamedScript', { title }));
      run.onclick = () => {
        const id = selected;
        if (!id) return;
        busy(id, async () => {
          await api.start(id, 'script', { id: entry.id, title });
          if (id === selected) setJournal(true);
        });
      };
      const manage = element('button', t('manage'), 'outline');
      manage.setAttribute('aria-label', t('manageNamedScript', { title }));
      manage.onclick = async () => {
        const version = scriptsVersion;
        manage.disabled = true;
        try {
          const script = await api.scriptInfo(entry.id);
          if (version !== scriptsVersion || workspaceMode !== 'script' || $('script-dialog').open) return;
          managedScript = script;
          $('continue-recording').hidden = !script.canContinueRecording ||
            !script.platforms.includes(devices.find(device => device.id === selected)?.platform);
          $('script-name').value = scriptTitle(managedScript);
          $('script-name').readOnly = managedScript.source === 'builtin';
          $('save-name').hidden = managedScript.source === 'builtin';
          $('remove-script').hidden = managedScript.source === 'builtin' || managedScript.archived;
          $('restore-script').hidden = !managedScript.archived;
          $('remove-confirm').hidden = true;
          setStatus('manage-feedback', '');
          $('script-dialog').showModal();
        } catch (error) {
          feedback('script-feedback', () => describe(error.message), 'error');
        } finally {
          manage.disabled = false;
        }
      };
      const icon = element('span', undefined, 'script-glyph');
      icon.setAttribute('aria-hidden', 'true');
      row.append(icon, body, run, manage);
      return row;
    });
  $('script-list').replaceChildren(
    ...(rows.length ? rows : [element('p', t('noScripts'), 'muted')]),
  );
  renderButtons();
}
async function refreshScripts(focusId) {
  const version = ++scriptsVersion;
  try {
    const rows = await api.scripts($('show-archived').checked);
    if (version !== scriptsVersion) return;
    scripts = rows;
    drawScripts();
    if (focusId && workspaceMode === 'script')
      Array.from($('script-list').children)
        .find((r) => r.dataset.id === focusId)
        ?.focus();
  } catch (e) {
    feedback('script-feedback', () => describe(e.message), 'error');
  }
}
$('script-search').oninput = drawScripts;
$('show-archived').onchange = () => refreshScripts();
$('import-script').onclick = () => $('script-file').click();
$('script-file').onchange = async () => {
  const file = $('script-file').files[0];
  $('script-file').value = '';
  if (!file) return;
  $('import-script').disabled = true;
  try {
    if (file.size > 8 * 1024 * 1024) throw Error('INVALID_FILE');
    const name = file.name.replace(/\.json$/i, '').slice(0, 100) || t('importedScript');
    const id = await api.importScript(name, await file.text());
    $('script-search').value = '';
    feedback('script-feedback', () => t('scriptImported', { name }), 'success');
    await refreshScripts(id);
  } catch (e) {
    feedback('script-feedback', () => describe(e.message), 'error');
  } finally {
    $('import-script').disabled = false;
  }
};
$('open-recording').onclick = async () => {
  const id = selected, chat = state(id).chat;
  if (!chat?.recordingId) return;
  $('open-recording').disabled = true;
  try {
    const scriptId = await api.saveRecording(chat.id, chat.title || t('chatRecording'));
    if (id !== selected) return;
    $('script-search').value = '';
    switchMode('script');
    await refreshScripts(scriptId);
    feedback('script-feedback', () => t('recordingSaved'), 'success');
  } catch (e) {
    message(id, () => describe(e.message));
  } finally {
    renderButtons();
  }
};
async function manageScript(action) {
  const entry = managedScript;
  if (!entry || $('script-dialog').dataset.busy) return;
  $('script-dialog').dataset.busy = 'true';
  try {
    if (action === 'continue') {
      const id = selected;
      const chat = await api.continueRecording(id, entry.id, entry.revision);
      $('script-dialog').close();
      if (selected === id) {
        switchMode('chat');
        await refreshLibrary(id, chat.id);
      }
      return;
    }
    if (action === 'rename') await api.renameScript(entry.id, $('script-name').value, entry.revision);
    if (action === 'remove') await api.removeScript(entry.id, entry.revision);
    if (action === 'restore') await api.restoreRecording(entry.id, entry.revision);
    if (action === 'export' && !(await api.exportScript(entry.id))) return;
    $('script-dialog').close();
    feedback(
      'script-feedback',
      () => t({
        rename: 'scriptRenamed',
        remove: 'scriptArchived',
        restore: 'scriptRestored',
        export: 'scriptExported',
      }[action]),
      'success',
    );
    await refreshScripts(action === 'remove' ? undefined : entry.id);
  } catch (e) {
    feedback('manage-feedback', () => describe(e.message), 'error');
  } finally {
    delete $('script-dialog').dataset.busy;
  }
}
$('save-name').onclick = () => manageScript('rename');
$('restore-script').onclick = () => manageScript('restore');
$('export-script').onclick = () => manageScript('export');
$('continue-recording').onclick = () => manageScript('continue');
$('remove-script').onclick = () => {
  $('remove-question').textContent = t('confirmArchive', { title: managedScript.title });
  $('remove-confirm').hidden = false;
  $('cancel-remove').focus();
};
$('cancel-remove').onclick = () => {
  $('remove-confirm').hidden = true;
};
$('confirm-remove').onclick = () => manageScript('remove');
function setJournal(expanded) {
  $('journal-content').hidden = !expanded;
  $('journal-toggle').setAttribute('aria-expanded', String(expanded));
}
$('journal-toggle').onclick = () => setJournal($('journal-content').hidden);
function displayRun(s, r) {
  if (!r) return;
  const records = new Map(s.history.map((x) => [x.id, x]));
  records.set(r.id, r);
  s.history = [...records.values()].sort((a, b) => b.started.localeCompare(a.started)).slice(0, 30);
}
function renderJournal() {
  const s = state(),
    r = s.current;
  const options = s.history.filter((x) => x.id !== s.active?.id);
  if (s.active && s.active.mode !== 'chat') options.unshift(s.active);
  $('history').hidden = !options.length;
  $('history').replaceChildren(
    ...options.map((x) => new Option(clock(x.started) + ' · ' + runTitle(x), x.id)),
  );
  if (r) $('history').value = r.id;
  $('run-status').textContent = r ? nice(r.status) : t('idle');
  $('run-status').dataset.status = r?.status || '';
  const es = r?.events || [],
    result = r?.result;
  const lastPage = result?.evidence?.at(-1)?.page;
  $('result-message').textContent = r
    ? [
        r.reason
          ? describe(r.reason)
          : lastPage === 'home'
            ? t('returnedToSettings')
            : runActive(r)
              ? t('executingRun', { title: runTitle(r) })
              : runTitle(r),
        result?.failedStep ? t('failedStep', { step: result.failedStep }) : '',
        result?.modelCalls !== undefined ? counted('modelCalls', result.modelCalls) : '',
        describe(r.historyError || r.cleanupError),
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const reads = ['preflight', 'execution', 'verification'].map(
    (phase) =>
      es.find((e) => e.kind === 'evidence' && e.phase === phase && typeof e.bluetooth === 'boolean')
        ?.bluetooth,
  );
  $('readings').hidden = !reads.some((v) => v !== undefined);
  $('readings')
    .querySelectorAll('b')
    .forEach((b, i) => (b.textContent = reads[i] === undefined ? '—' : reads[i] ? t('on') : t('off')));
  $('events').replaceChildren(
    ...es
      .slice()
      .reverse()
      .map((e) => {
        const li = element('li');
        li.append(
          element(
            'span',
            [e.phase ? nice(e.phase) : '', nice(e.name), e.status ? nice(e.status) : '']
              .filter(Boolean)
              .join(' · '),
          ),
          element('time', clock(e.at)),
        );
        return li;
      }),
  );
  $('journal-empty').hidden = !!r;
}
$('history').onchange = () => {
  const s = state();
  s.current = [s.active, ...s.history].find((x) => x?.id === $('history').value);
  renderJournal();
};
$('start').onclick = async () => {
  const id = selected;
  if (!id || !state().draft.trim()) return;
  if (model?.needsKey) {
    showModel();
    return;
  }
  await busy(id, async (s) => {
    const submitted = s.draft;
    await api.start(id, 'chat', { message: submitted.trim(), chatId: s.chat?.id, revision: s.chat?.revision });
    if (s.draft === submitted) s.draft = '';
  });
};
$('stop').onclick = $('chat-stop').onclick = async () => {
  const id = selected,
    s = state();
  if (!s.active) return;
  s.stopping = true;
  renderButtons();
  try {
    await api.stop(id, s.active.id);
  } catch (e) {
    message(id, () => describe(e.message));
    s.stopping = false;
    renderButtons();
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
  if (event.type === 'connection') {
    model = event.config;
    showConnection();
    if (model.connectionStatus === 'connecting' && !androidPreparing)
      setStatus('scan-status', () => t('connectingService'));
    if (model.connectionStatus === 'offline') setStatus('scan-status', () => describe(model.connectionError));
    if (model.connectionStatus === 'offline' || model.connectionStatus === 'connecting') {
      for (const [id, value] of states) if (value.frame) markFrame(id, null);
    }
    renderButtons();
    if (event.reconnected) void scan().then(() => {
      const id = selected;
      if (id && !state(id).frame && devices.find((t) => t.id === id)?.available) void refresh(id);
    });
    return;
  }
  const s = state(event.device);
  if (event.type === 'run') {
    const r = event.record;
    s.active = runActive(r) ? r : null;
    if (r.mode !== 'chat') s.current = r;
    if (!s.active) {
      if (r.mode !== 'chat') displayRun(s, r);
      else s.lastChatRun = r;
      if (r.mode === 'chat') {
        refreshLibrary(event.device, r.chatId);
        if (workspaceMode === 'script') refreshScripts();
      }
      s.stopping = false;
      if (r.reason === 'ACTION_OUTCOME_UNKNOWN') {
        requireReview(event.device);
        s.reviewAfterRun = true;
        message(event.device, () => t('outcomeRefreshing'), 'warning');
        if (selected === event.device) void refresh(event.device);
      } else if (selected === event.device) {
        setTimeout(() => {
          if (selected === event.device && !state().active && !state().busy) refresh(event.device);
        }, 200);
      }
    }
    if (selected === event.device) render();
  } else if (s.active?.id === event.runId) {
    if (event.type === 'frame') markFrame(event.device, event.frame);
    if (event.type === 'frameError') {
      message(event.device, () => withDetail(t('frameError'), describe(event.error)));
    }
    if (event.type === 'runConnectionError') message(event.device, () => describe(event.error), 'warning');
  }
});
function dialog(title, settings = false) {
  $('dialog-title').textContent = title;
  $('diagnostic-content').hidden = settings;
  $('model-content').hidden = !settings;
  if (!$('dialog').open) $('dialog').showModal();
}
let platformEnvironment;
function showPlatformTools() {
  return api
    .environment()
    .then((env) => {
      platformEnvironment = env;
      renderPlatformTools(env);
    })
    .catch((e) => {
      feedback('settings-status', () => describe(e.message), 'error');
    });
}
function renderPlatformTools(env) {
  $('platforms').replaceChildren(
    ...(model.macHost ? ['ios', 'android', 'harmony'] : ['android', 'harmony']).map((k) => {
      const row = element('p', nice(k) + ' · ' + t(env[k] ? 'toolchainFound' : 'toolchainMissing'));
      if (scanErrors[k]) row.append(' · ' + t('lastScanFailed') + ' · ' + describe(scanErrors[k]));
      if (k === 'android' && env.androidSetup.supported) {
        if (!env.android) {
          const setup = element('button', t('preparePlatform'), 'text-button');
          setup.onclick = prepareAndroid;
          row.append(setup);
        }
        const choose = element('button', t('chooseAndroidSdk'), 'text-button');
        choose.onclick = async () => {
          if (androidPreparing) return;
          choose.disabled = true;
          try {
            if (await api.chooseAndroidSdk()) {
              await rescanAndroid();
              await showPlatformTools();
            }
          } catch (e) {
            feedback('settings-status', () => describe(e.message), 'error');
          } finally {
            choose.disabled = false;
          }
        };
        row.append(choose);
      } else if (!env[k]) {
        const link = element('button', t('getPlatformTools'), 'text-button');
        link.onclick = async () => {
          link.disabled = true;
          try {
            await api.platformSetup(k);
          } catch (e) {
            feedback('settings-status', () => describe(e.message), 'error');
          } finally {
            link.disabled = false;
          }
        };
        row.append(link);
      }
      return row;
    }),
  );
}
function showModel() {
  if (!model) return;
  dialog(t('settings'), true);
  $('display-language').value = displayLanguage;
  $('connection-mode').value = model.mode || 'custom';
  $('endpoint').value = model.customEndpoint || model.endpoint;
  $('host-setup').hidden = !model.local;
  if (model.local) showPlatformTools();
  $('key').value = '';
  showConnectionFields();
  setStatus('settings-status', () => describe(model.storageWarning || model.connectionError));
  $('display-language').focus();
}

function showConnectionFields() {
  const mode = $('connection-mode').value;
  const manual = mode === 'custom';
  const { model: profile = '', useImages = false } = model.profiles?.[mode] || model;
  const current = mode === (model.mode || 'custom');
  const known = current ? (model.modelProfiles || []).map((item) => item.id) : [];
  const profiles = [...new Set(profile ? [...known, profile] : known)];
  $('custom-connection').hidden = !manual;
  if (!manual) $('key').value = '';
  $('local-service-detail').hidden = manual;
  $('model-id').replaceChildren(new Option('', ''), ...profiles.map((id) => new Option(id, id)));
  $('model-id').value = profile;
  $('use-images').checked = useImages;
  refreshSettingsText();
}
function refreshSettingsText() {
  $('dialog-title').textContent = t('settings');
  $('local-service-detail').textContent = t('localServiceHint');
  $('key').placeholder = (model.customHasKey ?? model.hasKey) ? t('keepToken') : t('enterToken');
  if ($('model-id').options[0]) $('model-id').options[0].textContent = t('defaultModel');
}

$('display-language').onchange = async (event) => {
  const select = event.currentTarget;
  select.disabled = true;
  try {
    const { language } = await api.setLanguage(select.value);
    changeLanguage(language);
  } catch (error) {
    select.value = displayLanguage;
    feedback('settings-status', () => describe(error.message), 'error');
  } finally {
    select.disabled = false;
  }
};
$('connection-mode').onchange = showConnectionFields;
$('model-settings').onclick = showModel;
$('diagnose-service').onclick = async () => {
  const button = $('diagnose-service');
  button.disabled = true;
  try {
    const checks = await api.diagnoseService();
    feedback('settings-status', () => checks.map(({ label, labelKey, status }) =>
      (labelKey ? t(labelKey) : nice(label)) + ' · ' + (status === 'ok' ? nice(status) : describe(status)),
    ).join(' | '), checks.some((check) => check.status !== 'ok') ? 'error' : 'success');
  } catch (error) {
    feedback('settings-status', () => describe(error.message), 'error');
  } finally {
    button.disabled = false;
  }
};
function showConnection() {
  $('service-location').textContent = model.mode === 'local'
    ? t('automaticLocal')
    : model.local ? t('customLocal') : t('remoteService');
  $('service-location').title = model.endpoint;
  $('emulator').hidden = !model.local || !model.macHost;
}
$('save-key').onclick = async () => {
  try {
    $('save-key').disabled = true;
    const nextMode = $('connection-mode').value;
    const changed = nextMode !== (model.mode || 'custom') ||
      (nextMode === 'custom' && (model.endpoint !== $('endpoint').value.trim().replace(/\/$/, '') || !!$('key').value.trim()));
    model = await api.saveSettings({
      mode: nextMode,
      endpoint: $('endpoint').value,
      model: $('model-id').value,
      useImages: $('use-images').checked,
      key: $('key').value,
    });
    if (changed) {
      states.clear();
      devices = [];
      selected = '';
      androidSetup = null;
      scripts = [];
      scriptsVersion++;
      render();
    }
    $('key').value = '';
    $('dialog').close();
    showConnection();
    composer();
    await scanPending;
    await scan();
    if (model.storageWarning) setStatus('scan-status', () => describe(model.storageWarning));
    if (workspaceMode === 'script') await refreshScripts();
  } catch (e) {
    feedback('settings-status', () => describe(e.message), 'error');
  } finally {
    $('save-key').disabled = false;
  }
};
$('dialog').onclose = () => {
  $('key').value = '';
};
$('diagnose').onclick = () => {
  const id = selected;
  busy(id, async (s) => {
    const report = await api.probe(id);
    s.diagnostic = report;
    if (selected !== id) return;
    dialog(t('diagnostics'));
    const rows = [
      report.controllable ? t('deviceControllable') : t('deviceUncontrollable'),
      ...report.probes.map(
        (p) =>
          nice(p.stage) +
          ' · ' +
          (p.ok ? nice('ok') : describe(p.error)) +
          (p.next && !Object.hasOwn(issueMessages, p.error) ? ' · ' + p.next : ''),
      ),
    ];
    const pending = report.unconfirmed.map(action =>
      element('p', t('pendingReview') + ' · ' + nice(action.action) + ' · ' + clock(action.dispatchedAt)));
    $('diagnostic-content').replaceChildren(...rows.map((v) => element('p', v)), ...pending);
  });
};
$('emulator').onclick = async () => {
  $('emulator').disabled = true;
  $('emulator').textContent = t('preparingEmulator');
  try {
    await api.startEmulator();
    await scan();
  } catch (e) {
    setStatus('scan-status', () => describe(e.message));
  } finally {
    $('emulator').disabled = false;
    $('emulator').textContent = t('startEmulator');
  }
};
$('scan').onclick = scan;
$('prepare-android').onclick = prepareAndroid;
$('refresh').onclick = () => refresh();

function changeLanguage(language) {
  translatePage(language);
  $('display-language').value = displayLanguage;
  for (const [id, text] of statusText) $(id).textContent = text();
  updateAndroidSetupButton();
  $('emulator').textContent = t($('emulator').disabled ? 'preparingEmulator' : 'startEmulator');
  if (model) showConnection();
  if (model && $('dialog').open && !$('model-content').hidden) {
    refreshSettingsText();
    if (model.local && platformEnvironment) renderPlatformTools(platformEnvironment);
  }
  if (workspaceMode === 'script') drawScripts();
  render();
}
changeLanguage(/^zh(?:-|$)/i.test(navigator.language) ? 'zh-CN' : 'en');
api.config().then(async (v) => {
  model = v;
  if (v.language && v.language !== displayLanguage) changeLanguage(v.language);
  else {
    showConnection();
    composer();
  }
  if (v.configError && v.mode === 'custom') {
    setStatus('scan-status', () => describe(v.configError));
    return;
  }
  await scan();
}).catch((error) => {
  setStatus('scan-status', () => describe(error.message));
});
