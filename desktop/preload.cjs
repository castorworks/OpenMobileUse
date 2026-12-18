const { contextBridge, ipcRenderer } = require('electron');
const bridge = {};
for (const method of [
  'devices',
  'probe',
  'refresh',
  'livePreview',
  'liveAction',
  'liveTouch',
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
  'scripts',
  'scriptInfo',
  'importScript',
  'renameScript',
  'removeScript',
  'restoreRecording',
  'saveRecording',
  'continueRecording',
  'exportScript',
  'startEmulator',
  'environment',
  'diagnoseService',
  'platformSetup',
  'chooseAndroidSdk',
]) {
  bridge[method] = async (...args) => {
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
