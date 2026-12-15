const { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } = require('electron');
const { basename, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const entry = join(__dirname, 'index.html');
const pageURL = pathToFileURL(entry).href;
const appIcon = join(__dirname, '..', 'docs', 'brand', 'open-mobile-use-icon.png');
const windowsShell = process.platform === 'win32' ? require('./windows-shell.cjs') : undefined;
app.setName('Open Mobile Use');
if (windowsShell) app.setAppUserModelId(windowsShell.appId);
let window,
  workbench,
  closing = false;

function startWorkbench(options) {
  return app.whenReady().then(async () => {
    if (!app.isPackaged && app.dock) app.dock.setIcon(appIcon);
    windowsShell?.updateShortcuts();
    const { configureHost } = await import('./setup.mjs');
    const { chooseAndroidSdk } = await import('./android-sdk.mjs');
    const { nativeText, localizeNativeMenu } = await import('./native-i18n.mjs');
    const { Workbench, errorCode } = await import('./workbench.mjs');
    const text = (key) => nativeText(workbench.language, key);
    const updateMenu = () => {
      const menu = Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]);
      localizeNativeMenu(menu, workbench.language, app.getName());
      Menu.setApplicationMenu(menu);
    };
    workbench = new Workbench(
      (event) => {
        if (window && !window.isDestroyed()) window.webContents.send('omu:event', event);
      },
      {
        secure: safeStorage,
        systemLanguage: app.getPreferredSystemLanguages()[0] || app.getLocale(),
        confirmSetup: async (message, detail, url) => {
          for (;;) {
            const { response } = await dialog.showMessageBox(window, {
              type: 'question',
              message,
              detail,
              buttons: [text('cancel'), text('viewLicense'), text('acceptAndInstall')],
              defaultId: 0,
              cancelId: 0,
            });
            if (response !== 1) return response === 2;
            await shell.openExternal(url);
          }
        },
        ...options,
      },
    );
    await workbench.preferences.load();
    const resources = {
      android: 'https://developer.android.com/studio',
      ios: 'https://apps.apple.com/app/xcode/id497799835',
      harmony: 'https://developer.huawei.com/consumer/cn/deveco-studio/',
    };
    const methods = [
      'devices',
      'probe',
      'refresh',
      'action',
      'start',
      'stop',
      'history',
      'runDetails',
      'config',
      'setLanguage',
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
    ipcMain.handle('omu:request', async (event, name, ...args) => {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== pageURL ||
        !methods.includes(name)
      )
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
          if (!Object.hasOwn(resources, args[0])) throw Error('INVALID_PLATFORM');
          if (args[0] === 'android' && ['win32', 'darwin'].includes(process.platform))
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
            await require('node:fs/promises').writeFile(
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
    updateMenu();
    window = new BrowserWindow({
      width: 1390,
      height: 890,
      minWidth: 960,
      minHeight: 680,
      backgroundColor: '#ffffff',
      icon: appIcon,
      title: 'Open Mobile Use',
      show: false,
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    if (windowsShell) window.setAppDetails(windowsShell.taskbarDetails());
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.once('ready-to-show', () => window.show());
    await window.loadFile(entry);
    workbench.startConnectionMonitor();
  });
}
module.exports = { startWorkbench };
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (closing || !workbench) return;
  event.preventDefault();
  closing = true;
  workbench.shutdown().finally(() => app.quit());
});
