const { app, BrowserWindow, dialog, Menu, safeStorage, shell } = require('electron');
const { join } = require('node:path');
const { registerRequests } = require('./ipc/requests.cjs');
const { pathToFileURL } = require('node:url');
const { desktopRoot } = require('./paths.cjs');
const entry = join(desktopRoot, 'index.html');
const pageURL = pathToFileURL(entry).href;
const appIcon = join(desktopRoot, '..', 'docs', 'brand', 'open-mobile-use-icon.png');
const windowsShell = process.platform === 'win32' ? require('./platform/windows-shell.cjs').createWindowsShell(app, shell) : undefined;
app.setName('Open Mobile Use');
if (windowsShell) app.setAppUserModelId(windowsShell.appId);
let window,
  workbench,
  closing = false;

function createWorkbenchWindow(requests) {
  const window = new BrowserWindow({
    width: 1390,
    height: 890,
    minWidth: 960,
    minHeight: 680,
    backgroundColor: '#ffffff',
    icon: appIcon,
    title: 'Open Mobile Use',
    show: false,
    webPreferences: {
      preload: join(desktopRoot, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  registerRequests({ ...requests, window, pageURL });
  const stopLive = () => { void requests.workbench.live?.stop(); };
  window.webContents.on('did-start-loading', stopLive);
  window.webContents.on('render-process-gone', stopLive);
  window.webContents.once('destroyed', stopLive);
  if (windowsShell) window.setAppDetails(windowsShell.taskbarDetails());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  return window;
}

function startWorkbench(options) {
  return app.whenReady().then(async () => {
    if (!app.isPackaged && app.dock) app.dock.setIcon(appIcon);
    windowsShell?.updateShortcuts();
    const { configureHost, setupHosSdk } = await import('./setup/host.mjs');
    const { chooseAndroidSdk } = await import('./setup/android-sdk.mjs');
    const { nativeText, localizeNativeMenu } = await import('./i18n.mjs');
    const { Workbench, errorCode } = await import('./workbench/workbench.mjs');
    const text = (key) => nativeText(workbench.language, key);
    const updateMenu = () => {
      const menu = Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]);
      localizeNativeMenu(menu, workbench.language, app.getName());
      Menu.setApplicationMenu(menu);
    };
    workbench = new Workbench(
      (event) => {
        if (window && !window.isDestroyed())
          window.webContents.send(event.type === 'livePreview' ? 'omu:live-preview' : 'omu:event', event);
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
    updateMenu();
    window = createWorkbenchWindow({ workbench, text, updateMenu, configureHost, chooseAndroidSdk, setupHosSdk, errorCode });
    window.once('ready-to-show', () => window.show());
    await window.loadFile(entry);
    workbench.startConnectionMonitor();
  });
}
module.exports = { startWorkbench, createWorkbenchWindow, entry };
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (closing || !workbench) return;
  event.preventDefault();
  closing = true;
  workbench.shutdown().finally(() => app.quit());
});
