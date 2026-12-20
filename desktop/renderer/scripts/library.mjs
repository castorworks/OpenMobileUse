import { t, nice, counted, describe, uiMessages } from '../i18n/index.mjs';
import { renderButtons } from '../components/buttons.mjs';
import { element } from '../components/dom.mjs';
import { createStudio } from './studio.mjs';
import { createRecorder } from './recorder.mjs';
import { editCommands, skillFields } from './skill-fields.mjs';

const builtinSkillNames = {
  'omu.open-settings@1': 'skillOpenSettings',
  'omu.bluetooth@1': 'skillBluetooth',
  'omu.home@1': 'skillHome',
  'omu.back@1': 'skillBack',
  'omu.dismiss-keyboard@1': 'skillDismissKeyboard',
  'omu.notifications@1': 'skillNotifications',
  'omu.control-center@1': 'skillControlCenter',
  'omu.control-center-button@1': 'skillControlCenterButton',
  'omu.app-drawer@1': 'skillAppDrawer',
  'omu.system-search@1': 'skillSystemSearch',
  'omu.settings-search@1': 'skillSettingsSearch',
  'omu.pull-to-refresh@1': 'skillPullToRefresh',
  'omu.long-press@1': 'skillLongPress',
  'omu.double-tap@1': 'skillDoubleTap',
  'omu.place-cursor@1': 'skillPlaceCursor',
  'omu.drag@1': 'skillDrag',
  'omu.precise-swipe@1': 'skillPreciseSwipe',
  'omu.local-scroll@1': 'skillLocalScroll',
  'omu.append-text@1': 'skillAppendText',
  'omu.replace-text@1': 'skillReplaceText',
  'omu.clear-text@1': 'skillClearText',
  'omu.edit-menu@1': 'skillEditMenu',
  'omu.find-in-list@1': 'skillFindInList',
  'omu.scroll-to-top@1': 'skillScrollToTop',
  'omu.scroll-to-bottom@1': 'skillScrollToBottom',
  'omu.open-list-item@1': 'skillOpenListItem',
  'omu.swipe-row@1': 'skillSwipeRow',
  'omu.expand-section@1': 'skillExpandSection',
  'omu.collapse-section@1': 'skillCollapseSection',
  'omu.set-checked@1': 'skillSetChecked',
  'omu.select-multiple@1': 'skillSelectMultiple',
  'omu.open-picker@1': 'skillOpenPicker',
  'omu.choose-option@1': 'skillChooseOption',
  'omu.pick-option@1': 'skillPickOption',
  'omu.set-slider@1': 'skillSetSlider',
  'omu.fill-field@1': 'skillFillField',
  'omu.dismiss-popup@1': 'skillDismissPopup',
  'omu.skip-ad@1': 'skillSkipAd',
  'omu.wait-for-text@1': 'skillWaitForText',
  'omu.switch-app@1': 'skillSwitchApp',
  'omu.handoff-text@1': 'skillHandoffText',
  'omu.recent-apps@1': 'skillRecentApps',
};
const skillSearchTerms = {
  skillFindInList: ['在列表里找'],
  skillScrollToTop: ['回到列表顶部', '滑到顶部'],
  skillScrollToBottom: ['滑到底部'],
  skillOpenListItem: ['点击列表项'],
  skillSwipeRow: ['左滑列表项', '右滑列表项'],
  skillExpandSection: ['展开列表'],
  skillCollapseSection: ['折叠列表'],
  skillSetChecked: ['取消勾选', '设置开关', 'set checkbox'],
  skillSelectMultiple: ['多选'],
  skillOpenPicker: ['打开下拉框', 'dropdown'],
  skillChooseOption: ['选择选项', '选择日期', '选择时间', 'date', 'time'],
  skillPickOption: ['下拉框中选择', '选择下拉选项', 'dropdown'],
  skillSetSlider: ['调节滑块', '滑块调到'],
  skillFillField: ['填写表单', '填写输入框'],
  skillDismissPopup: ['关闭弹窗', '关闭提示弹窗', 'close popup'],
  skillSkipAd: ['跳过开屏广告', 'skip advertisement'],
  skillWaitForText: ['等待文本'],
  skillSwitchApp: ['切换到', 'switch to app'],
  skillHandoffText: ['跨应用复制'],
  skillRecentApps: ['打开最近任务', '最近应用', '打开多任务界面', 'open app switcher', 'recent tasks'],
};
function scriptTitleKey(entry) {
  if (!entry.skill) return builtinSkillNames[entry.id + '@' + entry.version];
}
function scriptTitle(entry) {
  const key = scriptTitleKey(entry);
  return key ? t(key) : entry.title;
}

const skillReference = (entry) => entry.id + ' v' + entry.version;

export function createLibrary(ui, { status, busy, switchMode, setJournal, preview }) {
  const { $, api, state } = ui;
  const { message, feedback } = status;
  let installed = [], local = [], scriptsVersion = 0, scope = 'mine';
  const scopes = ['mine', 'installed'];
  const studio = createStudio(ui, (skill, original, exported) => {
    if (ui.recorder.active && !original && ui.workspaceMode === 'script') ui.recorder.reset();
    const entry = { ...skill, skill, stepCount: skill.steps.length };
    local = [entry, ...local.filter(item => item !== original)];
    $('script-search').value = '';
    switchMode('script');
    selectScope('mine');
    $('script-list').children[0]?.focus();
    feedback('script-feedback', () => t(exported ? 'skillExported' : 'skillReady', { name: skill.title }), 'success');
  }, requestParameters);
  ui.recorder = createRecorder(ui, { studio, busy, switchMode, preview });

  function resetScripts() {
    ui.recorder.reset();
    installed = [];
    local = [];
    if ($('skill-dialog').open) $('skill-dialog').close();
    if ($('skill-studio').open) $('skill-studio').close();
    scriptsVersion++;
    $('script-search').value = '';
    setScope('mine');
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
    const inputs = skillFields(fields, entry, specs);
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
    const entries = scope === 'mine' ? local : installed;
    $('skill-note').hidden = scope === 'installed' || !entries.length;
    $('skill-note').textContent = t('skillLocalNote');
    const rows = entries
      .filter((entry) => {
        const titleKey = scriptTitleKey(entry);
        const names = [entry.title, entry.description ?? '', ...(entry.keywords ?? []), ...(uiMessages[titleKey] ?? [])];
        names.push(t('skill'), skillReference(entry), entry.id + '@' + entry.version,
          entry.id.replaceAll('-', ' '), ...(skillSearchTerms[titleKey] ?? []));
        if (titleKey === 'skillEditMenu') names.push(...Object.values(editCommands).flatMap(key => uiMessages[key]));
        return names.some(name => name.toLocaleLowerCase().includes(query));
      })
      .map((entry) => {
        const title = scriptTitle(entry);
        const row = element('article', undefined, 'script-row');
        row.dataset.skillId = entry.id;
        row.dataset.skillVersion = entry.version;
        row.tabIndex = -1;
        const body = element('div', undefined, 'script-info');
        const platformText =
          entry.platforms.length === 3 ? t('allPlatforms') : entry.platforms.map(nice).join(' / ');
        const meta = [t(entry.skill ? 'skillMine' : 'skillInstalled'), skillReference(entry), platformText];
        if (entry.skill) meta.push(counted('stepCount', entry.stepCount));
        body.append(element('h3', title), element('p', meta.join(' · '), 'muted'));
        const icon = element('span', undefined, 'script-glyph');
        icon.setAttribute('aria-hidden', 'true');
        const run = element('button', t(entry.skill ? 'testSkill' : 'run'), 'outline run-script');
        run.dataset.platforms = entry.platforms.join(',');
        run.setAttribute('aria-label', t('runNamedScript', { title: title + ' · ' + skillReference(entry) }));
        run.onclick = () => {
          const id = ui.selected;
          if (!id) return;
          const submit = skillArgs => busy(id, async () => {
            const choice = { ...(entry.skill ? { skill: entry.skill } : { skillId: entry.id, skillVersion: entry.version }),
              title, ...(skillArgs && { skillArgs }) };
            await api.start(id, 'script', choice);
            if (id === ui.selected) setJournal(true);
          });
          if (entry.parameters === undefined) return submit();
          requestParameters(entry, title, args => {
            if (id !== ui.selected || !run.isConnected || run.disabled || ui.workspaceMode !== 'script') {
              feedback('script-feedback', () => t('skillTargetChanged'), 'error');
              return;
            }
            submit(args);
          });
        };
        row.append(icon, body, run);
        if (entry.skill) {
          const edit = element('button', t('editSkill'), 'outline');
          edit.onclick = () => studio.open(entry.skill, entry);
          row.append(edit);
        }
        return row;
      });
    const empty = scope === 'mine' ? 'noLocalSkills' : 'noInstalledSkills';
    $('script-list').replaceChildren(...(rows.length ? rows : [element('p', t(query ? 'noScripts' : empty), 'muted')]));
    renderButtons(ui);
  }

  async function refreshScripts() {
    const version = ++scriptsVersion;
    if (scope === 'mine') return drawScripts();
    try {
      const rows = await api.skills();
      if (version !== scriptsVersion) return;
      installed = rows;
      drawScripts();
    } catch (e) {
      if (version !== scriptsVersion) return;
      drawScripts();
      feedback('script-feedback', () => describe(e.message), 'error');
    }
  }

  function setScope(next) {
    scope = next;
    for (const name of scopes) $('skills-' + name).setAttribute('aria-pressed', String(name === next));
    $('script-feedback').textContent = '';
  }

  function selectScope(next) {
    setScope(next);
    if (next !== 'mine') drawScripts();
    return refreshScripts();
  }

  for (const name of scopes) $('skills-' + name).onclick = () => selectScope(name);
  $('script-search').oninput = drawScripts;
  $('new-skill').onclick = () => {
    const platform = ui.devices.find(d => d.id === ui.selected)?.platform;
    studio.open({ id: 'mobile-' + crypto.randomUUID().slice(0, 8), version: 1, title: '',
      platforms: platform ? [platform] : ['android', 'harmony', 'ios'], steps: [] });
  };
  $('import-skill').onclick = () => $('skill-file').click();
  $('skill-file').onchange = async () => {
    const file = $('skill-file').files[0];
    $('skill-file').value = '';
    if (!file) return;
    $('import-skill').disabled = true;
    try {
      if (file.size > 8 * 1024 * 1024) throw Error('INVALID_FILE');
      studio.open(await api.importSkill(new Uint8Array(await file.arrayBuffer())));
    } catch (e) {
      feedback('script-feedback', () => describe(e.message), 'error');
    } finally {
      $('import-skill').disabled = false;
    }
  };
  $('open-recording').onclick = async () => {
    const id = ui.selected, chat = state().chat;
    if (!chat?.recordingId) return;
    $('open-recording').disabled = true;
    try {
      const draft = await api.draftSkill({ conversationId: chat.id, title: chat.title || t('chatRecording') });
      if (id === ui.selected && state(id).chat?.id === chat.id) studio.open(draft);
    } catch (error) {
      message(id, () => describe(error.message));
    } finally {
      renderButtons(ui);
    }
  };

  return { drawScripts, refreshScripts, resetScripts };
}
