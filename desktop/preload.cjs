const { contextBridge, ipcRenderer } = require('electron');
// Authorize a single transfer during the actual keystroke on the canvas.
// A scripted event or a direct call from page JS cannot read or overwrite
// the user's clipboard through the connected phone.
let clipboardKey;
let replayClick;
window.addEventListener('click', event => {
  if (event.isTrusted && event.target?.id === 'replay-confirm') replayClick = event;
}, true);
window.addEventListener('keydown', event => {
  if (event.isTrusted && ['live-screen', 'live-keyboard'].includes(event.target?.id) && !event.repeat && !event.isComposing &&
      event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey && /^[cv]$/i.test(event.key))
    clipboardKey = event;
}, true);

const bridge = {};
for (const method of [
  'devices',
  'antiIdle',
  'probe',
  'refresh',
  'livePreview',
  'liveAction',
  'liveTouch',
  'liveClipboard',
  'liveKeyboard',
  'identifySkillTap',
  'acknowledgeAction',
  'action',
  'start',
  'stop',
  'history',
  'runDetails',
  'config',
  'setLanguage',
  'serviceSettings',
  'saveSettings',
  'library',
  'conversation',
  'renameConversation',
  'deleteConversation',
  'listGuides',
  'getGuide',
  'saveGuide',
  'deleteGuide',
  'learnGuide',
  'importGuide',
  'exportGuide',
  'exportRecording',
  'saveScreenshot',
  'reviewRecording',
  'confirmReplay',
  'discardReplay',
  'startEmulator',
  'environment',
  'diagnoseService',
  'platformSetup',
  'chooseAndroidSdk',
]) {
  bridge[method] = async (...args) => {
    if (method === 'confirmReplay') {
      const click = replayClick;
      replayClick = undefined;
      if (!click?.eventPhase || !document.getElementById('replay-dialog')?.open ||
          !document.getElementById('replay-reviewed')?.checked) throw Error('REPLAY_REVIEW_EXPIRED');
    }
    if (method === 'liveKeyboard' && document.activeElement?.id !== 'live-keyboard') throw Error('LIVE_CONTROL_UNAVAILABLE');
    if (method === 'liveClipboard') {
      const key = clipboardKey;
      clipboardKey = undefined;
      if (!key?.eventPhase || key.target !== document.activeElement ||
          args[2]?.action !== (key.key.toLowerCase() === 'c' ? 'copy' : 'paste'))
        throw Error('CLIPBOARD_UNAVAILABLE');
      if (args[2].recordSkill === true) {
        const recorder = document.getElementById('recorder');
        if (args[2].action !== 'paste' || !recorder || recorder.hidden || recorder.hasAttribute('data-paused'))
          throw Error('CLIPBOARD_UNAVAILABLE');
      }
    }
    const r = await ipcRenderer.invoke('omu:request', method, ...args);
    if (!r.ok) throw Error(r.message || r.error);
    return r.value;
  };
}
bridge.onEvent = (fn) => {
  const listener = (_, event) => fn(event);
  ipcRenderer.on('omu:event', listener);
  return () => ipcRenderer.removeListener('omu:event', listener);
};
bridge.onLivePreview = (fn) => {
  const listener = (_, frame) => fn(frame);
  ipcRenderer.on('omu:live-preview', listener);
  return () => ipcRenderer.removeListener('omu:live-preview', listener);
};
bridge.livePreviewAck = streamId => ipcRenderer.send('omu:live-preview-ack', streamId);
contextBridge.exposeInMainWorld('omu', bridge);
