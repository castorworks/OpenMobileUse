import { element } from '../components/dom.mjs';
import { t, nice, counted, describe } from '../i18n/index.mjs';
import { actionObservation, controlSelector, label } from '../devices/access.mjs';
import { createLiveInput } from './live-input.mjs';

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

function method(step) {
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

export function createRecorder(ui, { busy, switchMode, preview }) {
  const { $, api, state } = ui;
  let session, timer;
  const selected = () => ui.devices.find(device => device.id === ui.selected);
  const recording = id => !!session && session.device === id && id === ui.selected &&
    ui.workspaceMode === 'guide' && !session.paused;
  const rows = () => organizeSteps(session.receipts.filter(item => item.step), $('rec-tidy').checked);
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
    const visible = ui.workspaceMode === 'guide';
    const device = selected(), s = state();
    const offline = !device?.available || ui.model?.connectionStatus !== 'online';
    const locked = offline || device?.busy || device?.needsReview || s.active || s.busy || s.pendingActions.length;
    $('record-guide').disabled = !!locked || !!session || !!ui.guides?.pending;
    $('recorder').hidden = !visible || !session;
    $('guide-panel').hidden = $('guide-actions').hidden = ui.workspaceMode !== 'guide' || !$('recorder').hidden;
    if (!session) return;
    $('recorder').setAttribute('aria-label', t('guideRecord'));
    $('rec-goal').hidden = false;
    $('rec-goal').textContent = session.goal || '';
    const away = ui.selected !== session.device || offline;
    if (away || !visible) pause();
    const { paused, receipts, contacts, finishing, jobs } = session;
    const pending = session.pending || finishing;
    $('recorder').toggleAttribute('data-paused', paused);
    $('rec-status').textContent = t(paused ? 'recPaused' : 'recActive');
    $('rec-hint').textContent = t(away ? 'recAway' : finishing ? 'recFinishing' : paused ? 'recPausedHint'
      : jobs.size ? 'recRecognizing' : 'guideRecHint', { count: jobs.size });
    $('rec-pause').textContent = t(paused ? 'recResume' : 'recPause');
    $('rec-pause').disabled = pending || (paused && !!locked) || away;
    $('rec-finish').disabled = pending || (!contacts.size && !receipts.some(item => item.step));
    $('rec-undo').disabled = $('rec-finish').disabled || !!contacts.size;
    $('rec-restart').disabled = pending || away;
    $('rec-cancel').disabled = pending;
    const check = ['waitFor', 'check'].includes($('rec-action').value);
    const launch = $('rec-action').value === 'launchApp';
    const noField = !check && !launch && !!s.diagnostic?.visualFallback;
    $('rec-add').textContent = t(check ? 'recAddCheck' : launch ? 'recLaunch' : 'recType');
    $('rec-text').placeholder = t(check ? 'recExpected' : launch ? 'recAppId' : noField ? 'visualInputUnavailable' : 'recText');
    $('rec-text').setAttribute('aria-label', $('rec-text').placeholder);
    $('rec-home').disabled = $('rec-keyboard').disabled = $('rec-action').disabled =
      pending || paused || !!locked || !!contacts.size;
    $('rec-add').disabled = $('rec-text').disabled = $('rec-action').disabled || noField;
    const condition = !pending && !paused && !locked && actionObservation(ui, 'check') &&
      controlCondition(s.frame, s.hit, 'check');
    $('rec-selected').hidden = !condition;
    $('rec-control').textContent = condition ? condition.label || condition.reading?.label || condition.id : '';
  }
  function draw() {
    const items = rows();
    $('rec-count').textContent = counted('stepCount', items.length);
    const list = $('rec-steps');
    // Retain unchanged rows when a single target resolves in a long draft.
    const previous = session.drawn;
    if (!previous.length || !items.length) list.replaceChildren();
    for (let i = previous.length - 1; i >= items.length; i--) previous[i].row.remove();
    session.drawn = items.map(({ step, merged }, i) => {
      const old = previous[i];
      if (old?.step === step && old.merged === merged) return old;
      const row = element('div', undefined, 'rec-line rec-step');
      row.toggleAttribute('data-input', step.action === 'input');
      const value = step.text ?? step.label ?? step.reading?.label ?? step.app ?? step.id ?? step.inApp;
      const note = [method(step) && t(method(step)), merged > 1 && t('recMerged', { count: merged })].filter(Boolean);
      const badge = element('span', note.join(' · '), 'rec-method');
      badge.toggleAttribute('data-point', 'x' in step);
      row.append(element('span', String(i + 1), 'rec-number'), element('strong', nice(step.action)),
        element('span', value, 'muted'), badge);
      if (old) old.row.replaceWith(row);
      else list.append(row);
      return { row, step, merged };
    });
    if (!items.length) list.append(element('p', t('recEmpty'), 'muted'));
    if (items.length > previous.length) list.scrollTop = list.scrollHeight;
    sync();
  }
  function reset() {
    clearInterval(timer);
    session = undefined;
    $('rec-goal').textContent = '';
    $('rec-steps').replaceChildren();
    $('rec-control').textContent = '';
    $('rec-text').value = '';
    feedback('');
  }
  function begin(goal) {
    reset();
    const device = selected();
    session = { goal, device: device.id, platform: device.platform, receipts: [], segment: 0, pending: false, elapsed: 0,
      contacts: new Set(), jobs: new Set(), finishing: false, drawn: [] };
    $('rec-device').textContent = label(ui, device);
    $('rec-action').value = 'replace';
    $('rec-tidy').checked = true;
    resume();
    draw();
  }
  // Finishing waits for all dispatched touches and edits. Cancelling or
  // restarting a demonstration invalidates their outstanding replies.
  function track(owner) {
    const contact = Promise.withResolvers();
    owner.contacts.add(contact.promise);
    queueMicrotask(() => { if (owner === session && owner.contacts.has(contact.promise)) sync(); });
    return () => {
      if (!owner.contacts.delete(contact.promise)) return false;
      contact.resolve();
      return session === owner;
    };
  }
  function startInput(id, stream, key) {
    if (!recording(id)) return;
    const owner = session;
    // A submit or vertical move can change the focused field.
    if (key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown') {
      owner.segment++;
      return;
    }
    let receipt = owner.receipts.at(-1);
    if (receipt?.segment !== owner.segment || receipt.input?.stream !== stream) {
      if (key && key !== 'SelectAll') return;
      receipt = { segment: owner.segment, input: createLiveInput(stream) };
      owner.receipts.push(receipt);
    }
    const settle = track(owner), apply = receipt.input.reserve(key);
    function finish(text, reason) {
      if (!settle()) return;
      receipt.step = apply(text, !!reason);
      if (reason) {
        owner.segment++;
        feedback(t('recMissed') + ' · ' + describe(reason));
      }
      draw();
    }
    return {
      confirm(text) {
        if (!key && (typeof text !== 'string' || !text)) return finish(undefined, 'CLIPBOARD_UNAVAILABLE');
        finish(text);
      },
      cancel(reason) { finish(undefined, reason || 'LIVE_CONTROL_UNAVAILABLE'); },
    };
  }
  function freezeTap(owner, canvas) {
    if (!api.identifySkillTap || !canvas?.toBlob || owner.jobs.size + owner.contacts.size + Number(owner.pending) > 8 ||
        canvas.width * canvas.height > 4_000_000) return;
    // toBlob takes a snapshot now, before the next decoder output, and
    // encodes it asynchronously. A failed snapshot leaves the point intact.
    return new Promise(resolve => canvas.toBlob(resolve, 'image/png')).catch(() => null);
  }
  function recognizeTap(owner, receipt, picture) {
    const { action, x, y, inApp } = receipt.step;
    if (!picture || action !== 'tap' || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const job = (async () => {
      const blob = await picture;
      if (!blob || !owner.jobs.has(job) || session !== owner || !owner.receipts.includes(receipt)) return;
      const target = await api.identifySkillTap(await blob.arrayBuffer(), { x, y });
      if (target && owner.jobs.has(job) && session === owner && owner.receipts.includes(receipt))
        receipt.step = { ...target, ...(inApp && { inApp }) };
    })().catch(() => {}).finally(() => {
      delete receipt.job;
      if (owner.jobs.delete(job) && session === owner) draw();
    });
    receipt.job = job;
    owner.jobs.add(job);
  }
  // Reserve the position at DOWN. Replies and visual recognition can finish
  // out of order, but neither is allowed to append, retry or move a gesture.
  function startNative(id) {
    if (!recording(id)) return;
    const owner = session, receipt = { segment: owner.segment };
    owner.receipts.push(receipt);
    const settle = track(owner);
    let picture;
    return {
      freeze(canvas) { picture = freezeTap(owner, canvas); },
      cancel(reason) {
        if (!settle()) return;
        const index = owner.receipts.indexOf(receipt);
        if (index >= 0) owner.receipts.splice(index, 1);
        if (reason) {
          owner.segment++;
          feedback(t('recMissed') + ' · ' + describe(reason));
        }
        sync();
      },
      confirm(step, result) {
        if (!settle()) return;
        const context = result?.skillContext;
        const tap = step.action === 'tap';
        receipt.step = tap && context?.tap ? context.tap :
          { ...step, ...(context && { inApp: context.inApp, screen: context.screen }) };
        receipt.list = context?.list;
        if (!context?.tap && !result?.recordingError) recognizeTap(owner, receipt, picture);
        draw();
      },
    };
  }
  async function capture(id, send, canvas) {
    if (!recording(id) || session.pending) throw Error('DEVICE_BUSY');
    const owner = session, segment = session.segment;
    owner.pending = true;
    feedback(t('recPending'));
    sync();
    try {
      const picture = freezeTap(owner, canvas);
      const response = await send(true);
      if (owner !== session) return response;
      const { status, skillStep, skillList, skillLaunch, reason } = response.result;
      if (status === 'succeeded' && skillStep) {
        const receipt = { step: skillStep, list: skillList, launch: skillLaunch, segment };
        owner.receipts.push(receipt);
        if (response.result.directInput) recognizeTap(owner, receipt, picture);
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
  $('rec-pause').onclick = () => { if (session.paused) resume(); else pause(); sync(); };
  $('rec-cancel').onclick = () => { reset(); switchMode('guide'); };
  $('rec-restart').onclick = () => begin(session.goal);
  $('rec-undo').onclick = () => {
    if (session.contacts.size || session.finishing) return;
    // A selection or a completely erased entry has no visible step.
    while (session.receipts.length && !session.receipts.at(-1).step) session.receipts.pop();
    const removed = session.receipts.pop();
    if (removed?.job) session.jobs.delete(removed.job);
    session.segment++;
    feedback(t('recUndoHint'));
    draw();
  };
  $('rec-action').onchange = sync;
  $('rec-tidy').onchange = draw;
  function addCondition(step) {
    session.receipts.push({ step, segment: session.segment });
    feedback(t('guideCheckHint'));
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
    if (!recording(id) || $('rec-action').disabled) return;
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
  $('rec-finish').onclick = async () => {
    const owner = session;
    if (!owner || owner.finishing || owner.pending) return;
    owner.finishing = true;
    pause();
    sync();
    // Transport acknowledgements are required. Recognition is optional and
    // bounded so a stalled worker cannot hold an entire recording hostage.
    if (owner.contacts.size) await Promise.all(owner.contacts);
    if (owner.jobs.size) {
      let timer;
      await Promise.race([Promise.all(owner.jobs), new Promise(resolve => { timer = setTimeout(resolve, 4000); })]);
      clearTimeout(timer);
      owner.jobs.clear();
    }
    if (session !== owner) return;
    owner.finishing = false;
    sync();
    if (!owner.receipts.length || ui.workspaceMode !== 'guide' || ui.selected !== owner.device) return;
    const steps = rows().map(row => row.step);
    if (!steps.length) return;
    if (steps.length > 1000) return feedback(t('recTooLong'));
    const recording = { platform: owner.platform, steps };
    reset();
    sync();
    return ui.guides.learn(recording, owner.goal);
  };
  return { recording, capture, startNative, startInput, sync, reset, beginGuide: begin,
    get active() { return !!session; } };
}
