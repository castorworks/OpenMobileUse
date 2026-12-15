import { displayLanguage, t, nice, counted, clock, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { runActive } from '../state.mjs';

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
  const events = turn.events || [];
  const stateText =
    {
      running: t('inProgress'),
      queued: t('queued'),
      starting: t('connectingDevice'),
      cancelling: t('stopping'),
      succeeded: t('turnSucceeded'),
      cancelled: t('turnCancelled'),
      interrupted: t('turnInterrupted'),
      unknown: t('unknownOutcome'),
      failed: t('turnFailed'),
      needs_review: turn.replyRequested
        ? (hasFollowingTurn ? t('replied') : t('waitingForReply'))
        : (turn.replyRequested === false ? t('turnIncomplete') : t('unconfirmed')),
    }[turn.status] || '';
  const phase = turn.activity ? nice(turn.activity) : events.length ? '' : t('connectingDevice');
  if (row.dataset.status !== turn.status && (running || runActive({ status: row.dataset.status }))) details.open = running;
  row.dataset.status = turn.status;
  details.hidden = !running && !events.length && !loadDetails;
  details.ontoggle = () => { if (details.open) loadDetails?.(); };
  const meta = [
    running ? t('inProgress') : t('executionDetails'),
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
    (turn.status === 'succeeded' && !!turn.assistant) ||
    (turn.replyRequested && hasFollowingTurn);
  const text =
    turn.assistant ||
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
