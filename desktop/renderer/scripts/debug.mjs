import { t, nice, counted, describe } from '../i18n/index.mjs';
import { label } from '../devices/access.mjs';
import { runActive } from '../state.mjs';
import { parameterKeys } from './bindings.mjs';

// Report indices in the editor's original order, including skipped variants.
export function debugSelection(manifest, platform, start = 0, single = false) {
  if (!manifest.platforms.includes(platform)) throw Error('incompatibleTarget');
  const indices = [];
  const steps = manifest.steps.flatMap(({ platforms, ...step }, index) => {
    if (index < start || (single && index !== start) || (platforms && !platforms.includes(platform))) return [];
    indices.push(index);
    return [step];
  });
  if (!steps.length) throw Error('incompatibleTarget');
  const { parameters, ...base } = manifest;
  const keys = [...parameterKeys(steps)];
  const skill = { ...base, platforms: [platform], steps };
  if (keys.length) skill.parameters = Object.fromEntries(keys.map(key => [key, parameters[key]]));
  return { skill, indices };
}

export function createDebugger(ui, { read, requestParameters, report }) {
  const { $, api } = ui;
  const stop = $('studio-stop');
  const next = $('studio-next');
  let active, deviceId, nextIndex;
  const device = () => ui.devices.find(item => item.id === deviceId);
  const rows = () => Array.from($('studio-steps').children);
  function clear() {
    next.hidden = true;
    nextIndex = undefined;
    for (const row of rows()) {
      delete row.dataset.debug;
      const marker = row.querySelector('.debug-result');
      if (marker) marker.textContent = '';
    }
  }
  function ready() {
    next.hidden = true;
    deviceId = ui.selected;
    const target = device();
    $('studio-device').textContent = target?.available ? t('debugDevice', { device: label(ui, target) }) : t('chooseScriptTarget');
    $('studio-debug').disabled = !target?.available;
  }
  function lock(value) {
    $('studio-form').querySelector('.studio-content').inert = value;
    for (const key of ['save', 'keep', 'close', 'cancel', 'format']) $('studio-' + key).disabled = value;
    stop.hidden = !value;
    if (!value) active = undefined;
  }
  function update(record) {
    if (!active?.id || active.id !== record?.id) return;
    const { indices, following } = active;
    const list = rows();
    const mark = (index, failed) => {
      const row = list[indices[index - 1]];
      if (!row) return;
      row.dataset.debug = failed ? 'failed' : 'passed';
      row.querySelector('.debug-result').textContent = nice(failed ? 'failed' : 'succeeded');
    };
    if (runActive(record)) {
      record.events?.filter(e => e.status === 'succeeded').slice(0, indices.length).forEach((_, i) => mark(i + 1, false));
      return;
    }
    lock(false);
    const failed = record.result?.failedStep;
    const at = indices[failed - 1];
    if (record.status === 'succeeded') {
      indices.forEach((_, i) => mark(i + 1, false));
      if (following !== undefined) {
        nextIndex = following;
        next.hidden = false;
        list[following]?.focus();
      }
      report(t('debugPassed', { count: counted('stepCount', indices.length) }), true);
    } else {
      const reason = describe(record.reason || record.result?.reason || record.status);
      if (at === undefined) return report(reason);
      for (let i = 1; i <= failed; i++) mark(i, i === failed);
      list[at].focus();
      report(t('debugFailed', { index: at + 1, reason }));
    }
  }
  async function submit(selection, args) {
    if (active || !$('skill-studio').open) return;
    const s = ui.state(deviceId);
    if (ui.selected !== deviceId || !device()?.available) return report(t('skillTargetChanged'));
    if (s.busy || s.active || s.pendingActions.length) return report(describe('DEVICE_BUSY'));
    const run = { ...selection, device: deviceId };
    active = run;
    clear();
    lock(true);
    stop.disabled = true;
    report(t('debugBusy', { device: label(ui, device()) }), true);
    try {
      run.id = await api.start(run.device, 'script', { skill: run.skill, skillArgs: args });
      if (active !== run) return;
      stop.disabled = false;
      // The first and even the terminal event can arrive before IPC resolves.
      update(s.current);
    } catch (error) {
      if (active !== run) return;
      lock(false);
      report(describe(error.message));
    }
  }
  function start(index, single) {
    if (active || !device()?.available) return report(t('chooseScriptTarget'));
    try {
      const manifest = read(), platform = device().platform;
      const selection = debugSelection(manifest, platform, index, single);
      if (single) selection.following = debugSelection(manifest, platform, index).indices[1];
      const { skill } = selection;
      if (skill.parameters) requestParameters({ ...skill, skill }, skill.title, args => submit(selection, args));
      else return submit(selection);
    } catch (error) {
      report(t(error.message));
    }
  }
  $('studio-debug').onclick = () => start(0, false);
  next.onclick = () => { if (nextIndex !== undefined) return start(nextIndex, true); };
  stop.onclick = async () => {
    const run = active;
    if (!run?.id) return;
    stop.disabled = true;
    try {
      await api.stop(run.device, run.id);
    } catch (error) {
      if (active !== run) return;
      stop.disabled = false;
      report(describe(error.message));
    }
  };
  ui.debugEvent = event => {
    if (!active || event.device !== active.device) return;
    if (event.type === 'run' && event.record.mode === 'script' &&
        (!active.id || event.record.id === active.id)) {
      update(event.record);
      return true;
    }
    if (event.type === 'runConnectionError' && event.stopped)
      update({ id: event.runId, status: 'disconnected', reason: event.error });
  };
  return { start, clear, ready, reset() { if (active) lock(false); }, get running() { return !!active; } };
}
