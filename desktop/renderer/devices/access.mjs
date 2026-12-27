import { t } from '../i18n/index.mjs';

export const blockedScreens = new Set(['DEVICE_LOCKED', 'DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN', 'LOCK_STATE_UNAVAILABLE']);

export function preparation(s) {
  // Older services cannot distinguish a swipe-only screen from a passcode prompt.
  if (s.blockedReason !== 'DEVICE_LOCKED' ||
      (s.frame?.blockedReason && s.frame.blockedReason !== 'DEVICE_LOCKED')) return;
  return screenPreparation(s.frame?.screenState, s.frame?.availableSkills);
}

function screenPreparation(screen, skills) {
  if (Array.isArray(skills) && (!skills.includes('ensureDeviceReady') ||
      (screen?.power === 'asleep' && !skills.includes('wakeScreen')) ||
      (screen?.lock === 'swipe' && !skills.includes('dismissLockScreen')))) return;
  if (screen?.lock === 'swipe' && screen.power === 'asleep') return 'wakeAndSwipe';
  if (screen?.lock === 'swipe' && screen.power === 'awake') return 'dismissLockScreen';
  if (screen?.lock === 'unlocked' && screen.power === 'asleep') return 'wakeScreen';
}

export function deviceWarning(s) {
  if (!s.blockedReason) return t('probeFailed');
  if (s.blockedReason === 'DEVICE_AUTH_REQUIRED') return t('authenticationRequired');
  const prepare = preparation(s);
  if (!prepare) return t('readOnlyScreen');
  return t(prepare === 'wakeScreen' ? 'screenAsleep' : 'swipeAvailable');
}

// A status sample is display-only. Only a capture can issue an observation
// or authorize preparation, and a power probe cannot clear a sensitive view.
export function deviceBadge(device, s) {
  if (device.state === 'driver_unavailable' && device.errorCode === 'DEVICE_SESSION_CLOSE_FAILED')
    return ['warning', t('sessionCleanupPending')];
  if (!device.available) return ['offline', t(['unauthorized', 'offline'].includes(device.state) ? device.state : 'unavailable')];
  if (s.active || device.busy) return ['running', t('running')];
  if (device.needsReview || s.pendingActions?.length) return ['warning', t('pendingReview')];
  const screen = device.screenState;
  if (screen?.lock === 'authentication') return ['warning', t('authenticationRequired')];
  if (s.blockedReason === 'SENSITIVE_OR_BLOCKED_SCREEN') return ['warning', deviceWarning(s)];
  if (screen?.lock === 'swipe') {
    if (s.blockedReason === 'DEVICE_AUTH_REQUIRED') return ['warning', deviceWarning(s)];
    return ['warning', t(screenPreparation(screen, s.frame?.availableSkills) ? 'swipeAvailable' : 'readOnlyScreen')];
  }
  if (screen?.power === 'asleep') return ['warning', t('screenAsleep')];
  if (!s.blockedReason && s.diagnostic?.controllable === false) return ['warning', deviceWarning(s)];
  if (!s.blockedReason && s.diagnostic?.visualFallback) return ['ready', t('visualMode')];
  if (screen?.power === 'awake' && screen.lock === 'unlocked') return ['ready', t('ready')];
  if (s.blockedReason) return ['warning', deviceWarning(s)];
  return s.frame || s.diagnostic?.controllable ? ['ready', t('ready')] : ['discovered', t('discovered')];
}

export function applyBlockedStatus(s, reason, frame) {
  // A transition frame may still show the prior swipe screen after the
  // driver has detected a verification prompt.
  const blocked = reason === 'DEVICE_AUTH_REQUIRED' || reason === 'SENSITIVE_OR_BLOCKED_SCREEN'
    ? reason : frame?.blockedReason || reason;
  if (!blockedScreens.has(blocked)) return;
  s.blockedReason = blocked;
  s.diagnostic = { controllable: false };
}

export function label(ui, device) {
  const title = device.platform === 'android' && device.connection === 'emulator' ? t('androidEmulator') : device.model;
  return ui.devices.some(
    (other) => other.id !== device.id && other.model === device.model && other.platform === device.platform,
  )
    ? title + ' · ' + device.id.slice(-5)
    : title;
}

export function frameLifetime(frame) {
  if (frame?.observationTtlMs === undefined) return Infinity;
  const at = Date.parse(frame.observedAt);
  if (!Number.isFinite(at) || !Number.isFinite(frame.observationTtlMs) || frame.observationTtlMs <= 0) return 0;
  return at + frame.observationTtlMs - Date.now();
}

function canReadFrame(ui) {
  const { state } = ui;
  const s = state(),
    t = ui.devices.find((x) => x.id === ui.selected);
  return !!(
    !ui.live?.streaming && s.frame &&
    ui.displayedFrame === s.frame &&
    t?.available &&
    ui.model?.connectionStatus !== 'offline' && ui.model?.connectionStatus !== 'connecting' &&
    !t.needsReview && !s.pendingActions.length &&
    !s.busy &&
    !s.active &&
    frameLifetime(s.frame) > 0
  );
}

export function actionObservation(ui, action) {
  const s = ui.state();
  if (!canReadFrame(ui) || s.blockedReason || s.frame.blockedReason) return;
  if (s.frame.visualFallback && !['tap', 'swipe', 'back'].includes(action)) return;
  if (s.frame.observationId) return s.frame.observationId;
  if (action === 'tap' || action === 'swipe') return s.frame.gestureObservationId;
  if (action === 'back' && ui.devices.some(d => d.id === ui.selected && ['android', 'harmony'].includes(d.platform)))
    return s.frame.backObservationId;
}

export function canAct(ui) {
  return !!actionObservation(ui, 'tap');
}

// System keys operate on the device, not a point in a previously captured
// image. The service takes a fresh, guarded observation under its device lock.
export function canUseSystemKeys(ui) {
  const s = ui.state(), device = ui.devices.find(item => item.id === ui.selected);
  if (!device?.available || device.busy || device.needsReview || s.busy || s.active || s.pendingActions.length ||
      s.reviewAfterRun || s.watchError || s.blockedReason || s.frame?.blockedReason || s.diagnostic?.controllable === false ||
      device.screenState?.power === 'asleep' || ['authentication', 'swipe'].includes(device.screenState?.lock) ||
      ui.model?.connectionStatus !== 'online' || (s.recordManual && s.loadingChat)) return false;
  if (ui.recorder?.recording(ui.selected) && ui.$('rec-action').disabled) return false;
  return ui.live?.streaming ? !!ui.live.displayedStream : canReadFrame(ui);
}

export function controlSelector(controls, c) {
  if (!c) return;
  if (c.focusOnly) return { role: c.role };
  if (c.cardSelector?.within) return c.cardSelector;
  const peers = controls.filter(node => node.role === c.role);
  if (c.id && peers.filter(node => node.id === c.id).length === 1) return { id: c.id, role: c.role };
  const label = c.labels.find(text => peers.filter(node => node.labels.includes(text)).length === 1);
  if (label) return { label, role: c.role };
}

// A review refers to exactly the capture the user saw. A moving gesture
// preview is insufficient, even when it can be used for ordinary taps.
export function canReview(ui) {
  const s = ui.state();
  return !!(!ui.live?.streaming && s.pendingActions.length && !s.active && !s.busy &&
    ui.devices.some(d => d.id === ui.selected && d.available) &&
    !['offline', 'connecting'].includes(ui.model?.connectionStatus) &&
    s.frame?.observationId && ui.displayedFrame === s.frame && frameLifetime(s.frame) > 0);
}

export function hasCurrentChatFrame(ui, run) {
  const s = ui.state(), frame = s.frame, final = run.result?.frame;
  const review = run.status === 'failed' &&
    (blockedScreens.has(run.reason) || run.reason === 'NO_PROGRESS' || (!run.reason && run.result?.replyRequested));
  if (run.mode !== 'chat' || (run.status !== 'succeeded' && !review) || run.cleanupError ||
      s.reviewAfterRun || s.pendingActions.length || !canReadFrame(ui) || !final?.stable ||
      !frame?.observationId || frame.observationId !== final.observationId || !frame.observationTtlMs) return false;
  // The phone may finish unlocking between the failed check and the
  // terminal capture. Resolve the disagreement with a read-only refresh.
  if (run.reason === 'DEVICE_LOCKED' && final.screenState?.power === 'awake' &&
      final.screenState.lock === 'unlocked' && !final.blockedReason) return false;
  // Each verified capture has its own token. A delayed terminal event after
  // reconnecting must not suppress a refresh, even if the token is still valid.
  const age = Date.now() - Date.parse(frame.observedAt);
  return age >= 0 && age < Math.min(5000, frame.observationTtlMs);
}
