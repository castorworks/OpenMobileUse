const { dialog, ipcMain, shell } = require('electron');
const { basename } = require('node:path');
const { writeFile } = require('node:fs/promises');

function registerRequests({ window, pageURL, workbench, text, updateMenu, configureHost, chooseAndroidSdk, setupHosSdk, errorCode }) {
  const resources = {
    android: 'https://developer.android.com/studio',
    ios: 'https://apps.apple.com/app/xcode/id497799835',
    harmony: 'https://developer.huawei.com/consumer/cn/deveco-studio/',
  };
  const methods = [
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
  ];
  const trusted = event => window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === pageURL;
  ipcMain.on('omu:live-preview-ack', (event, streamId) => {
    if (trusted(event)) workbench.live?.ack(streamId);
  });
  ipcMain.handle('omu:request', async (event, name, ...args) => {
    if (!trusted(event) || !methods.includes(name))
      throw Error('Invalid workbench request');
    try {
      if (name === 'setLanguage') {
        const config = await workbench.setLanguage(args[0]);
        updateMenu();
        return { ok: true, value: config };
      }
      if (name === 'environment') {
        workbench.assertLocalHost();
        return { ok: true, value: await configureHost(process.env, workbench.language) };
      }
      if (name === 'platformSetup') {
        workbench.assertLocalHost();
        if (args.length !== 1 || typeof args[0] !== 'string') throw Error('INVALID_PLATFORM');
        if (args[0] === 'hoscrcpy') await setupHosSdk();
        else if (!Object.hasOwn(resources, args[0])) throw Error('INVALID_PLATFORM');
        else if (args[0] === 'android' && ['win32', 'darwin'].includes(process.platform))
          await workbench.emulator.ensure();
        else await shell.openExternal(resources[args[0]]);
        return { ok: true };
      }
      if (name === 'chooseAndroidSdk') {
        workbench.assertLocalHost();
        const folder = await dialog.showOpenDialog(window, {
          title: text('chooseSdk'),
          properties: ['openDirectory'],
        });
        return { ok: true, value: folder.canceled ? null : await chooseAndroidSdk(folder.filePaths[0], workbench.language) };
      }
      if (name === 'exportScript') {
        const { script, title } = await workbench.exportScript(args[0]);
        const file = await dialog.showSaveDialog(window, {
          title: text('exportScriptTitle'),
          defaultPath: basename(title).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_') + '.json',
          filters: [{ name: text('scriptFileType'), extensions: ['json'] }],
        });
        if (!file.canceled)
          await writeFile(
            file.filePath,
            JSON.stringify(script, null, 2) + '\n',
            { mode: 0o600 },
          );
        return { ok: true, value: !file.canceled };
      }
      return { ok: true, value: await workbench[name](...args) };
    } catch (e) {
      return {
        ok: false,
        error: errorCode(e),
      };
    }
  });
}

module.exports = { registerRequests };
