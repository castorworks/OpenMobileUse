import { createSession } from './state.mjs';
import { bindEvents } from './events.mjs';
import { bindRecordings } from './chat/recordings.mjs';
import { t, displayLanguage, translatePage, describe } from './i18n/index.mjs';
import { renderButtons } from './components/buttons.mjs';
import { createStatus } from './components/status.mjs';
import { createDevices } from './devices/list.mjs';
import { label } from './devices/access.mjs';
import { createFrameView } from './devices/frame.mjs';
import { createLiveView } from './devices/live.mjs';
import { createPreview } from './devices/preview.mjs';
import { bindManualControls } from './devices/manual.mjs';
import { createHistory } from './chat/history.mjs';
import { bindComposer } from './chat/composer.mjs';
import { createRecorder } from './guides/recorder.mjs';
import { createGuides } from './guides/library.mjs';
import { createSettings } from './settings/dialog.mjs';

if (!('omu' in window)) throw Error('WORKBENCH_PRELOAD_UNAVAILABLE');
const ui = createSession(window.omu, id => document.getElementById(id));
const { $, api, state, states } = ui;
const status = createStatus(ui);
const { message, renderNotice, setStatus, translateStatus } = status;
const renderFrame = createFrameView(ui);
const preview = createPreview(ui, { renderFrame, render, status });
const { busy, refresh, markFrame } = preview;
const history = createHistory(ui, { message });
const { refreshLibrary } = history;
ui.recorder = createRecorder(ui, { busy, switchMode, preview });
ui.recordings = bindRecordings(ui, { busy, message });
ui.guides = createGuides(ui, { status, switchMode });
ui.live = createLiveView(ui, { preview, renderFrame, message, refreshLibrary });
const deviceList = createDevices(ui, {
  refresh, markFrame, refreshLibrary, render, status, showPlatformTools: () => settings.showPlatformTools(),
});
const { scan, renderDevices, updateAndroidSetupButton } = deviceList;
const composer = bindComposer(ui, { history, busy, showModel: () => settings.showModel() });
const settings = createSettings(ui, { status, busy, markFrame, deviceList, render, composer, changeLanguage });
const { showConnection, translateSettings } = settings;
bindManualControls(ui, { preview, renderFrame, message, refreshLibrary });
bindEvents(ui, { status, preview, render, refreshLibrary, onConnection });

function render() {
  const device = ui.devices.find((x) => x.id === ui.selected);
  $('workspace-title').textContent = t({ chat: 'chat', guide: 'guideLibrary' }[ui.workspaceMode]);
  $('device-name').textContent = device ? label(ui, device) : t('selectDevice');
  renderDevices();
  renderFrame();
  renderNotice();
  renderButtons(ui);
  composer();
}

function switchMode(value) {
  ui.workspaceMode = value;
  const chatting = value === 'chat';
  $('chat-panel').hidden = !chatting;
  $('new-chat').hidden = !chatting;
  for (const mode of ['chat', 'guide']) {
    if (mode === value) $(mode + '-mode').setAttribute('aria-current', 'page');
    else $(mode + '-mode').removeAttribute('aria-current');
  }
  $('manual-record-label').hidden = !chatting || !state().chat?.id;
  render();
}
$('chat-mode').onclick = () => switchMode('chat');
$('guide-mode').onclick = () => {
  switchMode('guide');
  ui.guides.refresh();
};

function onConnection(event) {
  ui.model = event.config;
  showConnection();
  if (ui.model.connectionStatus === 'connecting' && !ui.androidPreparing)
    setStatus('scan-status', () => t('connectingService'));
  if (ui.model.connectionStatus === 'offline') setStatus('scan-status', () => describe(ui.model.connectionError));
  if (ui.model.connectionStatus !== 'online') {
    for (const [id, value] of states) if (value.frame) markFrame(id, null);
  }
  renderFrame();
  ui.recorder.sync();
  if (event.reconnected) void scan().then(() => {
    if (ui.workspaceMode === 'guide') void ui.guides.refresh();
    const id = ui.selected;
    if (id && !state(id).frame && ui.devices.find((t) => t.id === id)?.available) void refresh(id);
  });
}

function changeLanguage(language) {
  translatePage(language);
  $('display-language').value = displayLanguage;
  translateStatus();
  updateAndroidSetupButton();
  $('emulator').textContent = t($('emulator').disabled ? 'preparingEmulator' : 'startEmulator');
  translateSettings();
  ui.guides.draw();
  render();
}

changeLanguage(/^zh(?:-|$)/i.test(navigator.language) ? 'zh-CN' : 'en');
deviceList.watch(document);
api.config().then(async (v) => {
  ui.model = v;
  if (v.language && v.language !== displayLanguage) changeLanguage(v.language);
  else {
    showConnection();
    composer();
  }
  if (v.configError && v.mode === 'custom') {
    setStatus('scan-status', () => describe(v.configError));
    return;
  }
  await scan();
}).catch((error) => {
  setStatus('scan-status', () => describe(error.message));
});
