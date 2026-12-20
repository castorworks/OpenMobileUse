import { element } from '../components/dom.mjs';
import { t, nice, counted, describe } from '../i18n/index.mjs';
import { actionObservation, controlSelector, label } from '../devices/access.mjs';

function direction(step) {
  if (step.action !== 'swipe' || Math.abs(step.fromY - step.toY) < 0.15 ||
      Math.abs(step.fromX - step.toX) > 0.1) return;
  return step.fromY > step.toY ? 'up' : 'down';
}

function continuous(first, next) {
  if (first?.action !== 'input' || next.action !== 'input' ||
      !(first.id || first.label || first.screen) || first.reading?.value === undefined ||
      ['inApp', 'id', 'label', 'role', 'within'].some(key => first[key] !== next[key]) ||
      JSON.stringify(first.screen) !== JSON.stringify(next.screen)) return false;
  return (first.replace ? '' : first.reading.value) + first.text === next.reading?.value;
}

// Keep original receipts so disabling organization or undoing one gesture
// recovers exactly what the operator did, even after several merges.
export function organizeSteps(receipts, tidy = true) {
  const rows = [];
  for (const receipt of receipts) {
    const { segment, list } = receipt;
    const step = (tidy && receipt.launch) || receipt.step;
    const last = rows.at(-1);
    if (tidy && last?.segment === segment && continuous(last?.step, step)) {
      last.step = { ...last.step, replace: !!(step.replace || last.step.replace),
        text: step.replace ? step.text : last.step.text + step.text };
      last.merged++;
      continue;
    }
    const target = step.label || step.reading?.label;
    if (tidy && list && step.action === 'tap' && typeof target === 'string' && target.trim() &&
        target.length <= 100 && last && direction(last.step)) {
      const way = direction(last.step);
      let start = rows.length;
      while (start > 0) {
        const row = rows[start - 1];
        if (row.segment !== segment || row.list !== list || row.step.inApp !== step.inApp ||
            direction(row.step) !== way) break;
        start--;
      }
      const count = rows.length - start;
      if (count >= 2 && count <= 8) rows.splice(start, count, { segment, merged: count,
        step: { action: 'findInList', inApp: step.inApp, label: target, direction: way } });
    }
    rows.push({ segment, list, step, merged: 1 });
  }
  return rows;
}

export function method(step) {
  if (step.action === 'launchApp') return 'recApp';
  if (step.anchor) return 'recImage';
  if (step.action.endsWith('ScreenText')) return 'recOcr';
  if ('x' in step) return 'recPoint';
  if (step.within) return 'recCard';
  if (step.id) return 'recId';
  if (step.label || step.role) return 'recLabel';
}

export function controlCondition(frame, index, action) {
  const node = frame?.controls?.[index];
  if (!node?.enabled || node.secret || node.focusOnly) return;
  const selector = controlSelector(frame.controls, node);
  if (!selector) return;
  const reading = {};
  if (action === 'check') {
    if (node.editable && node.value !== undefined) reading.value = node.value;
    if (node.checked !== undefined) reading.checked = node.checked;
    if (selector.id && !node.editable && node.labels[0]) reading.label = node.labels[0];
  }
  return { action, ...selector, ...(frame.app && { inApp: frame.app }),
    ...(Object.keys(reading).length && { reading }) };
}

export function createRecorder(ui, { busy, studio, switchMode, preview }) {
  const { $, api, state } = ui;
  let session, timer;
  const selected = () => ui.devices.find(device => device.id === ui.selected);
  const recording = id => !!session && session.device === id && id === ui.selected &&
    ui.workspaceMode === 'script' && !session.paused;
  const rows = () => organizeSteps(session.receipts, $('rec-tidy').checked);
  const feedback = text => { $('rec-feedback').textContent = text; };
  function tick() {
    const seconds = Math.floor((session.elapsed + (session.paused ? 0 : performance.now() - session.start)) / 1000);
    $('rec-time').textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  }
  function pause() {
    if (!session || session.paused) return;
    session.elapsed += performance.now() - session.start;
    session.paused = true;
    session.segment++;
    clearInterval(timer);
    tick();
  }
  function resume() {
    session.paused = false;
    session.start = performance.now();
    clearInterval(timer);
    timer = setInterval(tick, 500);
    tick();
  }
  function sync() {
    const visible = ui.workspaceMode === 'script';
    const device = selected(), s = state();
    const offline = !device?.available || ui.model?.connectionStatus !== 'online';
    const locked = offline || device?.busy || device?.needsReview || s.active || s.busy || s.pendingActions.length;
    $('record-skill').disabled = !!locked;
    $('recorder').hidden = !visible || !session;
    $('script-panel').hidden = $('script-journal').hidden = $('skill-actions').hidden = !visible || !!session;
    if (!session) return;
    const away = ui.selected !== session.device || offline;
    if (away || !visible) pause();
    const { paused, pending, receipts } = session;
    $('recorder').toggleAttribute('data-paused', paused);
    $('rec-status').textContent = t(paused ? 'recPaused' : 'recActive');
    $('rec-hint').textContent = t(away ? 'recAway' : paused ? 'recPausedHint' : 'recHint');
    $('rec-pause').textContent = t(paused ? 'recResume' : 'recPause');
    $('rec-pause').disabled = pending || (paused && !!locked) || away;
    $('rec-finish').disabled = $('rec-undo').disabled = pending || !receipts.length;
    $('rec-restart').disabled = pending || away;
    $('rec-cancel').disabled = pending;
    const check = ['waitFor', 'check'].includes($('rec-action').value);
    const launch = $('rec-action').value === 'launchApp';
    $('rec-add').textContent = t(check ? 'recAddCheck' : launch ? 'recLaunch' : 'recType');
    $('rec-text').placeholder = t(check ? 'recExpected' : launch ? 'studioApp' : 'recText');
    $('rec-text').setAttribute('aria-label', $('rec-text').placeholder);
    $('rec-add').disabled = $('rec-text').disabled = $('rec-action').disabled = pending || paused || !!locked;
    $('rec-home').disabled = $('rec-keyboard').disabled = $('rec-add').disabled;
    const condition = !pending && !paused && !locked && actionObservation(ui, 'check') &&
      controlCondition(s.frame, s.hit, 'check');
    $('rec-selected').hidden = !condition;
    $('rec-control').textContent = condition ? condition.label || condition.reading?.label || condition.id : '';
  }
  function draw() {
    const items = rows();
    $('rec-count').textContent = counted('stepCount', items.length);
    const list = $('rec-steps');
    list.replaceChildren(...items.map(({ step, merged }, i) => {
      const row = element('div', undefined, 'rec-line rec-step');
      const value = step.text ?? step.label ?? step.reading?.label ?? step.app ?? step.id ?? step.inApp;
      const note = [method(step) && t(method(step)), merged > 1 && t('recMerged', { count: merged })].filter(Boolean);
      const badge = element('span', note.join(' · '), 'rec-method');
      badge.toggleAttribute('data-point', 'x' in step);
      row.append(element('span', String(i + 1), 'studio-number'), element('strong', nice(step.action)),
        element('span', value, 'muted'), badge);
      return row;
    }));
    if (!items.length) list.append(element('p', t('recEmpty'), 'muted'));
    list.scrollTop = list.scrollHeight;
    sync();
  }
  function reset() {
    clearInterval(timer);
    session = undefined;
    $('rec-steps').replaceChildren();
    $('rec-control').textContent = '';
    $('rec-text').value = '';
    feedback('');
  }
  function begin() {
    reset();
    const device = selected();
    session = { device: device.id, platform: device.platform, receipts: [], segment: 0, pending: false, elapsed: 0 };
    $('rec-device').textContent = label(ui, device);
    $('rec-action').value = 'replace';
    $('rec-tidy').checked = true;
    resume();
    draw();
  }
  async function capture(id, send) {
    if (!recording(id) || session.pending) throw Error('DEVICE_BUSY');
    const owner = session, segment = session.segment;
    owner.pending = true;
    feedback(t('recPending'));
    sync();
    try {
      const response = await send(true);
      if (owner !== session) return response;
      const { status, skillStep, skillList, skillLaunch, reason } = response.result;
      if (status === 'succeeded' && skillStep) {
        owner.receipts.push({ step: skillStep, list: skillList, launch: skillLaunch, segment });
        feedback('');
        draw();
      } else {
        owner.segment++;
        feedback([t('recMissed'), describe(reason)].filter(Boolean).join(' · '));
      }
      return response;
    } catch (error) {
      if (owner === session) {
        owner.segment++;
        feedback(t('recMissed') + ' · ' + describe(error.message));
      }
      throw error;
    } finally {
      owner.pending = false;
      if (owner === session) sync();
    }
  }
  $('record-skill').onclick = begin;
  $('rec-pause').onclick = () => { if (session.paused) resume(); else pause(); sync(); };
  $('rec-cancel').onclick = () => { reset(); switchMode('script'); };
  $('rec-restart').onclick = begin;
  $('rec-undo').onclick = () => {
    session.receipts.pop();
    session.segment++;
    feedback(t('recUndoHint'));
    draw();
  };
  $('rec-action').onchange = sync;
  $('rec-tidy').onchange = draw;
  function addCondition(step) {
    session.receipts.push({ step, segment: session.segment });
    feedback(t('recCheckHint'));
    draw();
  }
  function selectedCondition(action) {
    if (!recording(ui.selected) || session.pending || !actionObservation(ui, 'check')) return;
    const step = controlCondition(state().frame, state().hit, action);
    if (step) addCondition(step);
  }
  $('rec-check-control').onclick = () => selectedCondition('check');
  $('rec-wait-control').onclick = () => selectedCondition('waitFor');
  function perform(step, clearText = false) {
    const id = ui.selected, owner = session;
    if (!recording(id) || $('rec-add').disabled) return;
    return busy(id, async () => {
      const { result } = await capture(id, flag => api.action(id, step, undefined, undefined, undefined, flag));
      if (session !== owner) return;
      if (clearText && result.status === 'succeeded') $('rec-text').value = '';
      preview.markFrame(id, null);
      if (['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(result.reason)) preview.requireReview(id);
      if (!ui.live?.streaming) await preview.refreshFrame(id);
    });
  }
  $('rec-home').onclick = () => perform({ action: 'goHome' });
  $('rec-keyboard').onclick = () => perform({ action: 'dismissKeyboard' });
  $('rec-entry').onsubmit = event => {
    event.preventDefault();
    const text = $('rec-text').value, action = $('rec-action').value;
    if (!recording(ui.selected) || $('rec-add').disabled || !text) return;
    if (['waitFor', 'check'].includes(action)) {
      if (!text.trim()) return;
      $('rec-text').value = '';
      addCondition({ action, label: text.trim() });
      return;
    }
    if (action === 'launchApp') return perform({ action, app: text.trim() }, true);
    return perform({ action: 'input', text, replace: action === 'replace' }, true);
  };
  $('rec-finish').onclick = () => {
    pause();
    sync();
    studio.open({ schemaVersion: 1, id: 'mobile-' + crypto.randomUUID().slice(0, 8),
      version: 1, title: t('recName'), platforms: [session.platform], steps: rows().map(row => row.step) });
  };
  return { recording, capture, sync, reset, get active() { return !!session; } };
}
