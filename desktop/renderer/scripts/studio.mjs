import { t, nice, counted, describe } from '../i18n/index.mjs';
import { element } from '../components/dom.mjs';
import { bindingFields, fieldValue, setField, suggestions, parameterKeys } from './bindings.mjs';
import { createDebugger } from './debug.mjs';
import { method } from './recorder.mjs';

const platforms = ['android', 'harmony', 'ios'];
const templates = {
  launchApp: { app: '' }, tap: { label: '' }, input: { text: '' },
  verifiedSearch: { query: '', firstResult: false }, waitFor: { label: '' }, check: { label: '' },
  tapScreenText: { text: '' }, checkScreenText: { text: '' },
  dismissKeyboard: {}, back: {}, goHome: {}, pause: {},
};

export function buildManifest(fields, steps, previous = {}) {
  const { id, title, description, version, platforms } = fields;
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(id)) throw Error('skillIdError');
  if (!platforms.length) throw Error('skillSelectPlatform');
  if (!steps.length) throw Error('skillNeedSteps');
  const keys = parameterKeys(steps);
  if (keys.size > 8 || [...keys].some(k => !/^[a-z][a-zA-Z0-9_]{0,31}$/.test(k) ||
      k === 'constructor' || k === 'prototype')) throw Error('skillParamError');
  const parameters = Object.fromEntries([...keys].map(name => [
    name, Object.hasOwn(previous, name) ? previous[name] : { type: 'string', maxLength: 200 },
  ]));
  for (const step of steps) {
    if (step.action.endsWith('ScreenText') && step.text?.param) {
      const name = step.text.param;
      parameters[name] = { type: 'string', maxLength: Math.min(160, parameters[name].maxLength) };
    }
  }
  const keywords = fields.keywords.split(/[,，、]/u).map(s => s.trim()).filter(Boolean);
  return { schemaVersion: 1, id, version, title, ...(description && { description }),
    ...(keywords.length && { keywords }), platforms, ...(keys.size && { parameters }), steps: structuredClone(steps) };
}

function button(label, text, click, disabled = false) {
  const node = element('button', text, 'text-button');
  node.type = 'button';
  node.title = t(label);
  node.setAttribute('aria-label', t(label));
  node.disabled = disabled;
  node.onclick = click;
  return node;
}

function option(value, label) {
  const node = element('option', label);
  node.value = value;
  return node;
}

export function createStudio(ui, onReady, requestParameters) {
  const { $, api } = ui;
  const dialog = $('skill-studio'), form = $('studio-form'), picker = $('studio-picker');
  let draft, original, pending = false;
  const get = key => $('studio-' + key).value.trim();
  const report = (value, ok = false) => {
    $('studio-feedback').textContent = value;
    $('studio-feedback').toggleAttribute('data-ok', ok);
  };
  const debug = createDebugger(ui, { read, requestParameters, report });
  function read() {
    return buildManifest({
      id: get('id'), title: get('name'), version: Number(get('version')), description: get('purpose'),
      keywords: get('keywords'), platforms: platforms.filter(p => $('studio-' + p).checked),
    }, draft.steps, draft.parameters);
  }
  function preview() {
    if (!$('studio-api').open || !draft) return;
    try {
      const skill = read();
      const skillArgs = Object.fromEntries(Object.keys(skill.parameters ?? {}).map(key => [key, '<' + key + '>']));
      const body = { deviceId: '<deviceId>', kind: 'script', input: { skill, ...(skill.parameters && { skillArgs }) } };
      $('studio-payload').textContent = 'POST /api/runs\n\n' + JSON.stringify(body, null, 2);
    } catch (error) {
      $('studio-payload').textContent = t(error.message);
    }
  }
  function renderSuggestions() {
    $('studio-suggestions').replaceChildren(...suggestions(draft.steps).map(item => {
      const key = item.count > 1 ? 'studioLink' : 'studioSuggest';
      const text = t(key, { value: item.value, count: item.count }) + ' → ' + item.name;
      const link = button(key, text, () => { item.apply(); renderSteps(); });
      link.title = text;
      link.setAttribute('aria-label', text);
      return link;
    }));
  }
  function renderSteps(focus) {
    debug.clear();
    report('');
    const { steps } = draft;
    $('studio-count').textContent = counted('stepCount', steps.length);
    const rows = steps.map((step, index) => {
      const row = element('article', undefined, 'studio-step');
      const header = element('div', undefined, 'studio-step-head');
      const move = delta => {
        steps.splice(index, 1);
        if (delta) steps.splice(index + delta, 0, step);
        renderSteps(Math.min(steps.length - 1, index + delta));
      };
      row.tabIndex = -1;
      const note = element('span', '', 'muted');
      const annotate = () => {
        note.textContent = [method(step) && t(method(step)), step.inApp, step.id, step.platforms?.map(nice).join(' / '),
          step.anchor && step.label, step.direction].filter(Boolean).join(' · ');
      };
      annotate();
      header.append(element('span', String(index + 1), 'studio-number'), element('strong', nice(step.action)),
        note,
        button('studioMoveUp', '↑', () => move(-1), index === 0),
        button('studioMoveDown', '↓', () => move(1), index === steps.length - 1),
        button('studioRemove', '×', () => move(0)));
      row.append(header);
      const fields = bindingFields(step);
      const addInput = (key, caption) => {
        const group = element('div', undefined, 'studio-field');
        const input = element('input');
        input.value = step[key];
        input.setAttribute('aria-label', t(caption));
        input.placeholder = t(caption);
        input.oninput = () => { step[key] = input.value; };
        group.append(element('span', t(caption)), input);
        row.append(group);
      };
      if (step.action === 'launchApp') addInput('app', 'studioApp');
      if (!fields.includes('label') && !step.anchor && typeof step.label === 'string') addInput('label', 'studioLabel');
      for (const field of fields) {
        const group = element('div', undefined, 'studio-field');
        const mode = element('select'), input = element('input');
        const caption = t(field === 'label' ? 'studioLabel' : field === 'within' ? 'studioContainer' : 'studioValue');
        mode.setAttribute('aria-label', caption);
        mode.append(option('fixed', t('studioFixed')), option('param', t('studioParam')));
        const param = fieldValue(step, field)?.param;
        mode.value = param !== undefined ? 'param' : 'fixed';
        let fixed = param === undefined ? fieldValue(step, field) : '';
        let name = param ?? field + (index + 1);
        const update = () => {
          const variable = mode.value === 'param';
          input.placeholder = variable ? t('studioKey') : caption;
          input.setAttribute('aria-label', input.placeholder);
          input.value = variable ? name : fixed;
          input.required = variable;
          setField(step, field, variable ? { param: name } : fixed);
        };
        mode.onchange = () => { update(); renderSuggestions(); preview(); input.focus(); input.select(); };
        input.oninput = () => {
          if (mode.value === 'param') setField(step, field, { param: name = input.value.trim() });
          else setField(step, field, fixed = input.value);
        };
        update();
        group.append(mode, input);
        row.append(group);
      }
      if (step.action === 'waitFor') {
        const group = element('div', undefined, 'studio-field');
        const state = element('select'), timeout = element('input');
        state.setAttribute('aria-label', nice('waitFor'));
        state.append(option('visible', t('studioVisible')), option('hidden', t('studioHidden')));
        state.value = step.state ?? 'visible';
        state.onchange = () => {
          step.state = state.value;
          if (state.value === 'hidden') delete step.reading;
        };
        timeout.type = 'number';
        timeout.min = 1;
        timeout.max = 60000;
        timeout.value = step.timeoutMs ?? 5000;
        timeout.setAttribute('aria-label', t('studioTimeout'));
        timeout.title = t('studioTimeout');
        timeout.oninput = () => { step.timeoutMs = Number(timeout.value); };
        group.append(state, timeout);
        row.append(group);
      }
      const details = element('details'), data = element('pre');
      details.append(element('summary', t('studioCheck')), data);
      const refresh = () => {
        annotate();
        if (details.open) data.textContent = JSON.stringify(step, null, 2);
      };
      details.ontoggle = refresh;
      row.oninput = row.onchange = refresh;
      const tools = element('div', undefined, 'rec-line');
      const disabled = !ui.devices.find(item => item.id === ui.selected)?.available;
      tools.append(details, element('span', '', 'debug-result'),
        button('debugOne', t('debugOne'), () => debug.start(index, true), disabled),
        button('debugFrom', t('debugFrom'), () => debug.start(index, false), disabled));
      row.append(tools);
      return row;
    });
    $('studio-steps').replaceChildren(...(rows.length ? rows : [element('p', t('studioEmpty'), 'hint')]));
    if (focus !== undefined) (rows[focus] ?? picker).focus();
    renderSuggestions();
    preview();
  }

  function open(value, source) {
    if (pending || dialog.open) return;
    original = source;
    draft = structuredClone(value);
    $('studio-heading').textContent = t(source ? 'editSkill' : 'makeSkill');
    $('studio-id').value = draft.id;
    $('studio-version').value = draft.version;
    $('studio-name').value = draft.title;
    $('studio-purpose').value = draft.description ?? '';
    $('studio-keywords').value = (draft.keywords ?? []).join(', ');
    for (const platform of platforms) $('studio-' + platform).checked = draft.platforms.includes(platform);
    $('studio-api').open = false;
    debug.ready();
    picker.replaceChildren(...Object.keys(templates).map(action => option(action, nice(action))));
    report('');
    renderSteps();
    dialog.showModal();
    $('studio-name').focus();
    $('studio-name').select();
  }

  $('studio-add').onclick = () => {
    draft.steps.push({ action: picker.value, ...templates[picker.value] });
    renderSteps(draft.steps.length - 1);
  };
  $('studio-api').ontoggle = preview;
  form.oninput = () => { report(''); debug.clear(); renderSuggestions(); preview(); };
  dialog.oncancel = event => { if (pending || debug.running) event.preventDefault(); };
  $('studio-close').onclick = $('studio-cancel').onclick = () => { if (!pending && !debug.running) dialog.close(); };
  dialog.onclose = () => {
    debug.reset();
    draft = original = undefined;
    $('studio-steps').replaceChildren();
    $('studio-suggestions').replaceChildren();
    $('studio-payload').textContent = '';
    form.reset();
  };
  async function finish(exporting) {
    if (!dialog.open || pending || debug.running || !form.reportValidity()) return;
    pending = true;
    $('studio-save').disabled = $('studio-keep').disabled = true;
    try {
      const skill = read();
      if (exporting) {
        if (!await api.exportSkill(skill, $('studio-format').value)) return;
      } else await api.validateSkill(skill);
      const source = original;
      dialog.close();
      onReady(skill, source, exporting);
    } catch (error) {
      report(t(error.message) === error.message ? describe(error.message) : t(error.message));
    } finally {
      pending = false;
      $('studio-save').disabled = $('studio-keep').disabled = false;
    }
  }
  form.onsubmit = event => { event.preventDefault(); return finish(true); };
  $('studio-keep').onclick = () => finish(false);
  return { open };
}
