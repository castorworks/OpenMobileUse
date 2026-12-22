import { canAct, preparation } from '../devices/access.mjs';

// Older turns sometimes used replyRequested for both a question and a
// resumable pause. Only explicit host reasons distinguish the latter.
const paused = new Map([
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
  if (turn?.status === 'needs_review' && turn.reason === 'DEVICE_LOCKED') return 'turnLocked';
  if (turn?.status === 'needs_review') return paused.get(turn.reason);
  if (turn?.status === 'failed' && turn.reason === 'RUN_TIMEOUT') return 'turnTimeLimit';
}

export function awaitingReply(turn) {
  return !!turn?.replyRequested && !pauseLabel(turn);
}

const cannotResume = new Set([
  'ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED', 'PENDING_ACTION_REVIEW_REQUIRED',
  'RESUME_REVIEW_REQUIRED',
  'ACTION_NOT_VERIFIED', 'INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED',
  'SWIPE_RESULT_UNCONFIRMED', 'COMMENT_CLOSE_UNCONFIRMED', 'VIDEO_PAUSE_UNCONFIRMED',
]);

// Recheck on click as well as on render. The continuation sends just a
// chat revision and a message. The service reads the phone before acting.
export function resumeState(ui) {
  const s = ui.state(), last = s.chat?.turns?.at(-1);
  if (!s.chat?.id || !s.chat.revision || s.lastChatRun || s.active || !last ||
      !(['needs_review', 'cancelled'].includes(last.status) ||
        (last.status === 'failed' && ['RUN_INTERRUPTED', 'RUN_TIMEOUT'].includes(last.reason))) ||
      cannotResume.has(last.reason)) return;
  const device = ui.devices.find(d => d.id === ui.selected);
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
  if (pauseLabel(last) && last.reason !== 'DEVICE_LOCKED')
    return { enabled: ready, hint: 'resumeAutomaticCheck' };
  const current = canAct(ui);
  return { enabled: !s.loadingChat && current, hint: current || s.busy ? 'resumeHint' : 'resumeRefresh' };
}
