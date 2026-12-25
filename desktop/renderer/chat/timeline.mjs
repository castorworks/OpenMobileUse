import { displayLanguage, t, nice, counted, clock, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { runActive } from '../state.mjs';
import { pauseLabel } from './continuation.mjs';

function replyContent(text) {
  const body = document.createDocumentFragment();
  let block;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      block = undefined;
      continue;
    }
    const bullet = /^\s*(?:([-*•])|\d+[.)])\s+(.+)$/.exec(line);
    const tag = bullet ? (bullet[1] ? 'ul' : 'ol') : 'p';
    if (!block || block.localName !== tag) {
      block = document.createElement(tag);
      body.append(block);
    }
    const dest = bullet ? document.createElement('li') : block;
    if (bullet) block.append(dest);
    else if (block.childNodes.length) block.append(document.createElement('br'));
    // Model and device strings stay text, including anything that resembles HTML.
    for (const part of (bullet?.[2] || line).split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4)
        dest.append(element('strong', part.slice(2, -2)));
      else if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
        dest.append(element('code', part.slice(1, -1)));
      else dest.append(part);
    }
  }
  return body;
}

function turnDuration(started, ended) {
  if (!started || !ended) return '';
  const elapsed = Date.parse(ended) - Date.parse(started);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '';
  if (elapsed < 1000) return t('underSecond');
  const seconds = Math.round(elapsed / 1000);
  return seconds >= 60
    ? t('minutesSeconds', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
    : t('seconds', { seconds });
}

const turnMessages = {
  running: 'inProgress',
  queued: 'queued',
  starting: 'connectingDevice',
  cancelling: 'stopping',
  succeeded: 'turnSucceeded',
  cancelled: 'turnCancelled',
  interrupted: 'turnInterrupted',
  unknown: 'unknownOutcome',
  failed: 'turnFailed',
};

// Only include uncertain outcomes. For example, INPUT_FOCUS_UNCONFIRMED
// means no text was sent, whereas INPUT_NOT_VERIFIED follows a write.
const unverifiedResults = new Set([
  'INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED', 'SEARCH_RESULTS_UNVERIFIED',
  'APP_NOT_FOREGROUND', 'BLUETOOTH_STATE_UNVERIFIED', 'SWITCH_STATE_UNVERIFIED',
  'POPUP_DISMISS_UNVERIFIED', 'SECTION_STATE_UNVERIFIED', 'FORM_RESULT_UNVERIFIED',
  'SWIPE_RESULT_UNCONFIRMED', 'VIDEO_PAUSE_UNCONFIRMED', 'COMMENT_CLOSE_UNCONFIRMED',
  'KEYBOARD_DISMISS_UNVERIFIED', 'ACTION_OUTCOME_UNKNOWN', 'ACTION_REVIEW_REQUIRED', 'ACTION_NOT_VERIFIED',
  'FINDING_UNVERIFIED',
]);

export function turnStatusText(turn, hasFollowingTurn) {
  const paused = pauseLabel(turn);
  if (paused) return t(paused);
  const { status, reason } = turn;
  if (status === 'failed') {
    return t(unverifiedResults.has(reason) ? 'turnUnverified' : 'turnIncomplete');
  }
  return Object.hasOwn(turnMessages, status) ? t(turnMessages[status]) : '';
}

// Previous services always asked for manual unlocking. Only replace the
// complete stock notice. Keep saved results and custom instructions intact.
export function turnAnswer(turn) {
  if (turn.status === 'failed' && turn.reason === 'STALE_OBSERVATION' &&
      (turn.assistant === '多次读取后仍未取得稳定的手机画面。请确认手机已解锁并停在目标应用后回复。' ||
        turn.assistant === 'The phone screen remained unstable after several attempts. Please unlock the phone, open the target app, and reply.'))
    return t('screenChangedHelp');
  if (turn.status === 'failed' && turn.reason === 'DEVICE_LOCKED' &&
      (!turn.assistant || turn.assistant === '手机已锁屏。请在手机上解锁，然后回复「继续」。' ||
        turn.assistant === 'The phone is locked. Please unlock it and reply to continue.'))
    return t('lockPauseHelp');
  return turn.assistant;
}

const phases = new Map([
  ['native', 'nativePhase'], ['ocr', 'ocrPhase'], ['iconLens', 'iconsPhase'],
  ['location', 'locationPhase'], ['decision', 'decisionPhase'],
]);

export function updateTurn(row, turn, hasFollowingTurn, loadDetails) {
  if (!row.firstChild) {
    const details = element('details', undefined, 'turn-process');
    const summary = element('summary');
    summary.append(element('span'), element('span', undefined, 'collapsed-activity'));
    details.append(
      summary,
      element('ol', undefined, 'turn-events'),
      element('div', undefined, 'turn-activity'),
    );
    row.append(
      element('p', turn.user, 'user-message'),
      details,
      element('div', undefined, 'turn-state'),
      element('div', undefined, 'assistant-message'),
    );
  }
  const [user, details, stateLabel, answer] = row.children;
  if (user.textContent !== turn.user) user.textContent = turn.user;
  const [summary, list, activity] = details.children;
  const running = runActive(turn);
  // Activity is already shown live under the list and in the collapsed summary.
  const events = (turn.events || []).filter(event => event.name !== 'activity' || event.status);
  const stateText = turnStatusText(turn, hasFollowingTurn);
  const phase = turn.activity ? nice(turn.activity) : events.length ? '' : t('connectingDevice');
  if (row.dataset.status !== turn.status && (running || runActive({ status: row.dataset.status }))) details.open = running;
  row.dataset.status = turn.status;
  details.hidden = !running && !events.length && !loadDetails && !turn.guideRef;
  details.ontoggle = () => { if (details.open) loadDetails?.(); };
  const meta = [
    running ? t('inProgress') : t('executionDetails'),
    turn.guideRef?.name && t('guideUsed', turn.guideRef),
    events.length ? counted('eventCount', events.length) : '',
    turnDuration(turn.started, turn.ended),
  ]
    .filter(Boolean)
    .join(' · ');
  if (summary.firstChild.textContent !== meta) summary.firstChild.textContent = meta;
  const brief = running && phase ? ' · ' + phase : '';
  if (summary.lastChild.textContent !== brief) summary.lastChild.textContent = brief;
  const activityText = running ? phase : turn.loadingDetails ? t('loadingDetails') : '';
  activity.hidden = !activityText;
  if (activity.textContent !== activityText) activity.textContent = activityText;
  if (row.dataset.language !== displayLanguage || list.children.length > events.length) {
    list.replaceChildren();
    row.dataset.language = displayLanguage;
  }
  for (let i = list.children.length; i < events.length; i++) {
    const event = events[i];
    const li = element('li');
    const phaseKey = phases.get(event.phase);
    if (phaseKey && event.status === 'observed') {
      li.className = 'event-detail';
      const ms = event.durationMs;
      const elapsed = !Number.isFinite(ms) ? '' : ms < 1000
        ? t('phaseMillis', { ms }) : t('seconds', { seconds: (ms / 1000).toFixed(1) });
      li.append(
        element('small', t(phaseKey), 'phase-label'),
        element('span', event.name),
        element('small', elapsed, 'phase-time'),
        element('time', clock(event.at)),
      );
      list.append(li);
      continue;
    }
    const ok = ['dispatched', 'succeeded', 'observed'].includes(event.status);
    li.className = ok ? 'event-ok' : 'event-review';
    li.append(
      element('span', event.message || nice(event.name)),
      element('small', nice(event.status)),
      element('time', clock(event.at)),
    );
    list.append(li);
  }
  if (stateLabel.textContent !== stateText) stateLabel.textContent = stateText;
  stateLabel.hidden =
    running ||
    (turn.status === 'succeeded' && !!turn.assistant);
  const text =
    turnAnswer(turn) ||
    (running
      ? ''
      : turn.reason
        ? describe(turn.reason)
        : turn.status === 'interrupted'
          ? t('interruptedRun')
          : '');
  const warning = turn.historyError ? describe(turn.historyError) : '';
  if (answer.renderedText !== text || answer.renderedWarning !== warning) {
    answer.replaceChildren(replyContent(text));
    if (warning) answer.append(element('p', warning, 'hint'));
    answer.renderedText = text;
    answer.renderedWarning = warning;
  }
  answer.hidden = !text && !warning;
}
