import { canAct, preparation } from '../devices/access.mjs';

const paused = new Map([
  ['RUN_TIMEOUT', 'turnTimeLimit'],
  ['FINDINGS_INCOMPLETE', 'collectionIncomplete'],
  ['FINDING_UNVERIFIED', 'collectionIncomplete'],
  ['DUPLICATE_FINDING', 'collectionIncomplete'],
  ['STALE_OBSERVATION', 'unstableScreen'],
  ['TIME_BUDGET', 'turnTimeLimit'],
  ['DECISION_BUDGET', 'turnDecisionLimit'],
  ['MODEL_REPLY_TRUNCATED', 'turnTruncated'],
  ['MODEL_INVALID_JSON', 'turnNoAction'],
  ['MODEL_INVALID_TOOL_CALL', 'turnNoAction'],
  ['MODEL_TOOL_CALL_REQUIRED', 'turnNoAction'],
  ['NO_PROGRESS', 'turnIncomplete'],
  ['ACTION_NOT_AUTHORIZED', 'turnIncomplete'],
  ['NAVIGATION_LOOP', 'turnIncomplete'],
]);

export function pauseLabel(turn) {
  if (turn?.status === 'failed' && turn.reason === 'DEVICE_LOCKED') return 'turnLocked';
  if (turn?.status === 'failed') return paused.get(turn.reason);
}

const cannotResume = new Set([
  'INVALID_ACTION_INTENT',
  'ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED', 'PENDING_ACTION_REVIEW_REQUIRED',
  'RESUME_REVIEW_REQUIRED',
  'ACTION_NOT_VERIFIED', 'INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED',
  'SWIPE_RESULT_UNCONFIRMED', 'COMMENT_CLOSE_UNCONFIRMED', 'VIDEO_PAUSE_UNCONFIRMED',
]);

const connectionFailures = new Set([
  'DEVICE_SESSION_CLOSE_FAILED', 'DEVICE_OFFLINE', 'DEVICE_UNAVAILABLE', 'APPIUM_SESSION_UNAVAILABLE', 'APPIUM_UNREACHABLE',
]);

// Recheck on click as well as on render. The continuation sends just a
// chat revision and a message. The service reads the phone before acting.
export function resumeState(ui) {
  const s = ui.state(), last = s.chat?.turns?.at(-1);
  if (!s.chat?.id || !s.chat.revision || s.lastChatRun || s.active || !last ||
      !['failed', 'cancelled'].includes(last.status) ||
      cannotResume.has(last.reason)) return;
  const device = ui.devices.find(d => d.id === ui.selected);
  if (device?.state === 'driver_unavailable' && device.errorCode === 'DEVICE_SESSION_CLOSE_FAILED')
    return { enabled: false, hint: 'sessionCleanupPending' };
  if (!device?.available || ['offline', 'connecting'].includes(ui.model?.connectionStatus) || s.watchError)
    return { enabled: false, hint: 'resumeReconnect' };
  if (device.needsReview || s.pendingActions.length || s.reviewAfterRun === 'review')
    return { enabled: false, hint: 'reviewHint' };
  if (s.reviewAfterRun) return { enabled: false, hint: 'resumeRefresh' };
  const ready = !s.busy && !s.loadingChat;
  // An old lock interruption can be continued with the same live checks
  // as a new task. Never send an unlock gesture or a preview token here.
  if (pauseLabel(last) && preparation(s))
    return { enabled: ready, hint: 'resumePrepare' };
  if (s.blockedReason || s.frame?.blockedReason)
    return { enabled: false, hint: 'resumeRefresh' };
  // Earlier services reported a lost connection only as a cleanup warning.
  const lostSession = last.reason === 'DEVICE_ERROR' && last.historyError === 'DEVICE_SESSION_CLOSE_FAILED';
  if (last.status === 'failed' && (connectionFailures.has(last.reason) || lostSession) && s.diagnostic?.controllable)
    return { enabled: ready && !device.busy, hint: 'resumeAutomaticCheck' };
  // Older builds could stop before offering Home on a moving video. The
  // service rechecks the saved request, constraints and current device.
  if (last.status === 'failed' && last.reason === 'MODEL_STOPPED' && last.resumeHome)
    return { enabled: ready, hint: 'resumeAutomaticCheck' };
  if (pauseLabel(last) && last.reason !== 'DEVICE_LOCKED')
    return { enabled: ready, hint: 'resumeAutomaticCheck' };
  const current = canAct(ui);
  return { enabled: !s.loadingChat && current, hint: current || s.busy ? 'resumeHint' : 'resumeRefresh' };
}
