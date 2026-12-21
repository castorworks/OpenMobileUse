import { element } from '../components/dom.mjs';
import { t, nice, describe, displayLanguage, counted } from '../i18n/index.mjs';
import { label } from '../devices/access.mjs';

function template() {
  return (displayLanguage === 'zh-CN' ? [
    '---', 'name: 技能名称', 'description: 说明什么任务适合参考此技能', '---', '',
    '## 操作经验', '', '## 遇到歧义时', '', '## 完成依据', '',
  ] : [
    '---', 'name: Skill name', 'description: When to use this skill', '---', '',
    '## How to choose a path', '', '## When to ask for help', '', '## Completion criteria', '',
  ]).join('\n');
}

export function createGuides(ui, { status, switchMode }) {
  const { $, api, state } = ui;
  const dialog = $('guide-dialog'), confirm = $('guide-delete-dialog');
  const goal = $('guide-goal'), markdown = $('guide-markdown');
  const selected = () => ui.devices.find(d => d.id === ui.selected);
  let entries = [], revision = 0, draft, loading = false, sourceRequest;
  const feedback = (value, tone = 'info') => status.feedback('guide-feedback', value, tone);
  const report = (value, tone = 'info') => status.feedback('guide-status', value, tone);

  function sync() {
    const device = selected();
    for (const button of $('guide-panel').hidden ? [] : $('guide-list').querySelectorAll('.guide-attach')) {
      button.disabled = !device || !button.dataset.platforms.split(',').includes(device.platform);
      button.title = button.disabled ? t('guideSelectDevice') : '';
    }
    $('guide-resume').hidden = !draft;
    $('guide-resume').textContent = t(draft?.busy === 'learn' ? 'guideLearning' : 'guideResume');
    $('import-guide').disabled = $('new-guide').disabled = !!draft || !!sourceRequest;
  }

  function draw() {
    const search = $('guide-search').value.trim().toLocaleLowerCase();
    const rows = entries.filter(item => [item.name, item.description, ...(item.keywords || [])]
      .some(text => text.toLocaleLowerCase().includes(search))).map(item => {
      const row = element('article', undefined, 'guide-row');
      row.dataset.id = item.id;
      const meta = element('div', undefined, 'guide-meta');
      meta.append(element('h3', item.name), element('span', 'v' + item.version, 'badge'),
        element('span', item.platforms.map(nice).join(' / '), 'muted'));
      const preview = element('details'), body = element('pre');
      preview.append(element('summary', t('guideRead')), body);
      preview.ontoggle = async () => {
        if (!preview.open || preview.dataset.loaded) return;
        preview.dataset.loaded = 'true';
        body.textContent = t('guideLoading');
        try {
          const guide = await api.getGuide({ id: item.id });
          if (guide.version !== item.version) throw Error('GUIDE_VERSION_MISMATCH');
          body.textContent = guide.markdown;
        } catch (e) {
          body.textContent = describe(e.message);
          delete preview.dataset.loaded;
        }
      };
      const actions = element('div', undefined, 'manage-actions');
      const edit = element('button', t('guideEdit'), 'outline');
      edit.onclick = () => readSource(() => api.getGuide({ id: item.id }), true);
      const attach = element('button', t('guideAttach'), 'primary guide-attach');
      attach.dataset.platforms = item.platforms.join(',');
      attach.onclick = () => {
        if (!item.platforms.includes(selected()?.platform)) return;
        state().guideRef = { id: item.id, version: item.version, name: item.name };
        switchMode('chat');
        $('prompt').focus();
      };
      actions.append(edit, attach);
      row.append(meta, element('p', item.description), preview, actions);
      return row;
    });
    const empty = element('p', t(search ? 'guideNoMatches' : 'guideEmpty'), 'muted');
    $('guide-list').replaceChildren(...(rows.length || loading ? rows : [empty]));
    sync();
  }

  async function refresh(success) {
    const current = ++revision;
    loading = true;
    feedback(() => t('guideLoading'));
    draw();
    try {
      const items = await api.listGuides();
      if (revision !== current) return;
      entries = items;
      feedback(success || '', success ? 'success' : 'info');
    } catch (e) {
      if (revision !== current) return;
      entries = [];
      feedback(() => describe(e.message), 'error');
    } finally {
      if (revision === current) {
        loading = false;
        draw();
      }
    }
  }

  function showDraft() {
    const reviewing = draft.markdown !== undefined;
    const busy = !!draft.busy;
    $('guide-heading').textContent = t(reviewing ? 'guideReviewTitle' : draft.conversationId ? 'guideFromChat' : 'guideRecord');
    $('guide-review').hidden = !reviewing;
    $('guide-teach').hidden = reviewing;
    $('guide-source').textContent = draft.source || '';
    $('guide-begin').textContent = t(draft.device ? 'guideBegin' : draft.failed ? 'guideRetry' : 'guideLearn');
    $('guide-begin').hidden = reviewing || busy;
    $('guide-save').hidden = $('guide-export').hidden = !reviewing;
    $('guide-delete').hidden = !draft.original;
    $('guide-hide').hidden = !!draft.device || (busy && draft.busy !== 'learn');
    $('guide-cancel').hidden = busy;
    $('guide-cancel').textContent = t(draft.recording || (reviewing && !draft.original) ? 'guideDraftDiscard' : 'cancel');
    goal.disabled = reviewing || busy;
    markdown.disabled = !reviewing || busy;
    $('guide-save').disabled = $('guide-export').disabled = $('guide-delete').disabled = busy;
    $('guide-begin').disabled = busy || !goal.value.trim();
    ui.recorder.sync();
    sync();
  }

  function open(next) {
    if (next) {
      draft = next;
      report('');
      goal.value = draft.goal || '';
      markdown.value = draft.markdown ?? '';
    }
    showDraft();
    dialog.showModal();
    (draft.markdown !== undefined ? markdown : goal).focus();
  }

  function discard() {
    draft = undefined;
    goal.value = markdown.value = '';
    $('guide-source').textContent = $('guide-delete-note').textContent = '';
    report('');
    if (confirm.open) confirm.close();
    if (dialog.open) dialog.close();
    ui.recorder.sync();
    sync();
  }

  function occupied() {
    if (sourceRequest) return true;
    if (ui.recorder.active) {
      switchMode('guide');
      return true;
    }
    if (!draft) return false;
    open();
    return true;
  }

  async function readSource(read, existing = false) {
    if (occupied()) return;
    const key = sourceRequest = {};
    ui.recorder.sync();
    sync();
    try {
      const document = await read();
      if (sourceRequest === key && document && ui.workspaceMode === 'guide')
        open({ markdown: document.markdown, original: existing ? document : undefined });
    } catch (error) {
      if (sourceRequest === key) feedback(() => describe(error.message), 'error');
    } finally {
      if (sourceRequest === key) {
        sourceRequest = undefined;
        ui.recorder.sync();
        sync();
      }
    }
  }

  async function perform(action) {
    if (!draft || draft.busy) return;
    const owner = draft, original = owner.original;
    const ref = original && { id: original.id, version: original.version };
    owner.busy = action;
    showDraft();
    report(action === 'learn' ? () => t('guideLearning') : '');
    try {
      if (action === 'learn') {
        const source = owner.conversationId ? { conversationId: owner.conversationId } : { recording: owner.recording };
        const result = await api.learnGuide({ goal: goal.value.trim(), ...source });
        if (draft !== owner) return;
        owner.markdown = markdown.value = result.markdown;
        owner.recording = owner.conversationId = undefined;
        report('');
      } else if (action === 'export') {
        const exported = await api.exportGuide({ markdown: markdown.value });
        if (draft === owner && exported) report(() => t('guideExported'), 'success');
      } else {
        const saved = action === 'delete' ? await api.deleteGuide(ref)
          : await api.saveGuide({ ...ref, markdown: markdown.value });
        if (draft !== owner) return;
        if (ref) for (const s of ui.states.values()) if (s.guideRef?.id === ref.id) s.guideRef = undefined;
        discard();
        $('guide-search').value = '';
        switchMode('guide');
        // A draft started in chat may predate the first library read.
        entries = entries.filter(item => item.id !== ref?.id);
        if (action !== 'delete') entries.unshift(saved);
        return refresh(() => action === 'delete' ? t('guideDeleted') : t('guideSaved', saved));
      }
    } catch (error) {
      if (draft !== owner) return;
      if (action === 'learn') owner.failed = true;
      report(() => action === 'learn' && owner.recording
        ? describe(error.message) + ' ' + t('guideRecordingKept') : describe(error.message), 'error');
    } finally {
      if (draft === owner) {
        owner.busy = undefined;
        showDraft();
        if (action === 'learn' && dialog.open && !markdown.disabled) markdown.focus();
      }
    }
  }

  $('guide-search').oninput = draw;
  $('guide-resume').onclick = () => open();
  $('new-guide').onclick = () => { if (!occupied()) open({ markdown: template() }); };
  $('import-guide').onclick = () => readSource(() => api.importGuide());
  $('record-guide').onclick = () => {
    if (occupied() || !selected() || ui.recorder.active) return;
    open({ device: ui.selected, source: t('guideDemo', { device: label(ui, selected()) }) });
  };
  $('learn-chat').onclick = () => {
    const chat = state().chat;
    if (!chat?.recordingId || occupied()) return;
    open({ conversationId: chat.id, goal: chat.title, source: counted('stepCount', chat.stepCount) });
  };
  goal.oninput = () => { $('guide-begin').disabled = !goal.value.trim(); };
  $('guide-form').onsubmit = event => {
    event.preventDefault();
    if (!draft || draft.busy) return;
    if (draft.markdown !== undefined) return perform('save');
    const task = goal.value.trim();
    if (!task) return;
    if (!draft.device) return perform('learn');
    if (draft.device !== ui.selected || ui.recorder.active || !selected()?.available)
      return report(() => t('recAway'), 'error');
    discard();
    if ($('record-guide').disabled) return feedback(() => describe('DEVICE_BUSY'), 'error');
    ui.recorder.beginGuide(task);
  };
  $('guide-cancel').onclick = discard;
  $('guide-hide').onclick = () => { dialog.close(); switchMode('guide'); };
  dialog.oncancel = event => {
    event.preventDefault();
    if (!$('guide-hide').hidden) $('guide-hide').click();
    else if (!draft?.busy) discard();
  };
  $('guide-export').onclick = () => perform('export');
  $('guide-delete').onclick = () => {
    $('guide-delete-note').textContent = t('guideDeleteConfirm', draft.original);
    confirm.showModal();
    $('guide-delete-cancel').focus();
  };
  $('guide-delete-cancel').onclick = () => confirm.close();
  $('guide-delete-confirm').onclick = () => { confirm.close(); return perform('delete'); };

  function reset() {
    revision++;
    entries = [];
    loading = false;
    sourceRequest = undefined;
    discard();
    feedback('');
    $('guide-search').value = '';
    $('guide-list').replaceChildren();
  }
  function learn(recording, task) {
    open({ recording, goal: task, source: counted('stepCount', recording.steps.length) });
    return perform('learn');
  }
  return { refresh, draw, sync, reset, learn, get pending() { return !!draft || !!sourceRequest; } };
}
