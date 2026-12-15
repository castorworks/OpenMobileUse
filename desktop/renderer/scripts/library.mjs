import { t, nice, counted, describe } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { element } from '../components/dom.mjs';

const builtinScriptNames = {
  '145ff830-1c70-40f8-9373-e840e047d239': 'builtinBluetooth',
  'aafae2cd-e08b-46be-a005-9125b9e9b1e8': 'builtinSearch',
};
const builtinSkillNames = {
  'omu.open-settings@1': 'skillOpenSettings',
  'omu.bluetooth@1': 'skillBluetooth',
};
function scriptTitle(entry) {
  const key = entry.source === 'skill'
    ? builtinSkillNames[entry.id + '@' + entry.version]
    : entry.source === 'builtin' && builtinScriptNames[entry.id];
  return key ? t(key) : entry.title;
}

const skillReference = (entry) => entry.id + ' v' + entry.version;

export function createLibrary(ui, { status, busy, switchMode, refreshLibrary, setJournal }) {
  const { $, api, state } = ui;
  const { message, feedback, setStatus } = status;
  let scripts = [], scriptsVersion = 0, managedScript = null;

  function resetScripts() {
    scripts = [];
    managedScript = null;
    if ($('skill-dialog').open) $('skill-dialog').close();
    scriptsVersion++;
    $('script-list').replaceChildren();
  }

  function requestParameters(entry, title, submit) {
    const dialog = $('skill-dialog'), form = $('skill-form'), fields = $('skill-fields');
    const specs = Object.entries(entry.parameters ?? {});
    if (!specs.length || specs.length > 8 || specs.some(([, spec]) => spec?.type !== 'string' ||
        !Number.isInteger(spec.maxLength) || spec.maxLength < 1 || spec.maxLength > 200)) {
      feedback('script-feedback', () => describe('INVALID_SKILL_ARGUMENTS'), 'error');
      return;
    }
    $('skill-title').textContent = title + ' · ' + skillReference(entry);
    $('skill-target').textContent = $('script-target').textContent;
    const inputs = specs.map(([key, spec]) => {
      const name = key === 'query' ? t('skillParameterQuery') : key;
      const label = element('label', t('skillParameter', { name, max: spec.maxLength }));
      const input = element('input');
      input.required = true;
      input.spellcheck = false;
      input.oninput = () => input.setCustomValidity(input.value.trim() && input.value.length <= spec.maxLength
        ? '' : describe('INVALID_SKILL_ARGUMENTS'));
      label.append(input);
      fields.append(label);
      return [key, input];
    });
    $('skill-cancel').onclick = () => dialog.close();
    dialog.onclose = () => {
      fields.replaceChildren();
      form.onsubmit = null;
    };
    form.onsubmit = event => {
      event.preventDefault();
      if (!dialog.open || !form.reportValidity()) return;
      const args = Object.fromEntries(inputs.map(([name, input]) => [name, input.value]));
      dialog.close();
      submit(args);
    };
    dialog.showModal();
    inputs[0][1].focus();
  }

  function drawScripts() {
    const query = $('script-search').value.trim().toLocaleLowerCase();
    const rows = scripts
      .filter((entry) => {
        const names = [scriptTitle(entry), entry.title];
        if (entry.source === 'skill') names.push(t('skill'), skillReference(entry));
        return names.some(name => name.toLocaleLowerCase().includes(query));
      })
      .map((entry) => {
        const title = scriptTitle(entry);
        const skill = entry.source === 'skill';
        const row = element('article', undefined, 'script-row');
        if (skill) {
          row.dataset.skillId = entry.id;
          row.dataset.skillVersion = entry.version;
        } else row.dataset.id = entry.id;
        row.tabIndex = -1;
        const body = element('div', undefined, 'script-info');
        const platformText =
          entry.platforms.length === 3 ? t('allPlatforms') : entry.platforms.map(nice).join(' / ');
        const meta = skill
          ? [t('skill'), skillReference(entry), platformText]
          : [t(entry.source === 'builtin' ? 'builtin' : 'saved'), platformText, counted('stepCount', entry.stepCount)];
        if (entry.archived) meta.push(t('archived'));
        body.append(element('h3', title), element('p', meta.join(' · '), 'muted'));
        const run = element('button', t('run'), 'outline run-script');
        run.dataset.platforms = entry.platforms.join(',');
        run.dataset.archived = String(entry.archived);
        run.setAttribute('aria-label', t('runNamedScript', { title: skill ? title + ' · ' + skillReference(entry) : title }));
        run.onclick = () => {
          const id = ui.selected;
          if (!id) return;
          const submit = skillArgs => busy(id, async () => {
            const choice = skill ? {
              skillId: entry.id, skillVersion: entry.version, title, ...(skillArgs && { skillArgs }),
            } : { id: entry.id, title };
            await api.start(id, 'script', choice);
            if (id === ui.selected) setJournal(true);
          });
          if (!skill || entry.parameters === undefined) return submit();
          requestParameters(entry, title, args => {
            if (id !== ui.selected || !run.isConnected || run.disabled || ui.workspaceMode !== 'script') {
              feedback('script-feedback', () => t('skillTargetChanged'), 'error');
              return;
            }
            submit(args);
          });
        };
        const icon = element('span', undefined, 'script-glyph');
        icon.setAttribute('aria-hidden', 'true');
        row.append(icon, body, run);
        if (skill) return row;
        const manage = element('button', t('manage'), 'outline');
        manage.setAttribute('aria-label', t('manageNamedScript', { title }));
        manage.onclick = async () => {
          const version = scriptsVersion;
          manage.disabled = true;
          try {
            const script = await api.scriptInfo(entry.id);
            if (version !== scriptsVersion || ui.workspaceMode !== 'script' || $('script-dialog').open) return;
            managedScript = script;
            $('continue-recording').hidden = !script.canContinueRecording ||
              !script.platforms.includes(ui.devices.find(device => device.id === ui.selected)?.platform);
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
        row.append(manage);
        return row;
      });
    $('script-list').replaceChildren(
      ...(rows.length ? rows : [element('p', t('noScripts'), 'muted')]),
    );
    renderButtons(ui);
  }

  async function refreshScripts(focusId) {
    const version = ++scriptsVersion;
    try {
      const rows = await api.scripts($('show-archived').checked, true);
      if (version !== scriptsVersion) return;
      scripts = rows;
      drawScripts();
      if (focusId && ui.workspaceMode === 'script')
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
    const id = ui.selected, chat = state(id).chat;
    if (!chat?.recordingId) return;
    $('open-recording').disabled = true;
    try {
      const scriptId = await api.saveRecording(chat.id, chat.title || t('chatRecording'));
      if (id !== ui.selected) return;
      $('script-search').value = '';
      switchMode('script');
      await refreshScripts(scriptId);
      feedback('script-feedback', () => t('recordingSaved'), 'success');
    } catch (e) {
      message(id, () => describe(e.message));
    } finally {
      renderButtons(ui);
    }
  };

  async function manageScript(action) {
    const entry = managedScript;
    if (!entry || $('script-dialog').dataset.busy) return;
    $('script-dialog').dataset.busy = 'true';
    try {
      if (action === 'continue') {
        const id = ui.selected;
        const chat = await api.continueRecording(id, entry.id, entry.revision);
        $('script-dialog').close();
        if (ui.selected === id) {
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

  return { drawScripts, refreshScripts, resetScripts };
}
