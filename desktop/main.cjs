const { app, safeStorage, shell } = require('electron');
const { startWorkbench } = require('./main/window.cjs');
if (process.argv.includes('--reload-build')) {
  // Like shortcut maintenance, this command runs without a BrowserWindow,
  // even if a workbench already owns the single-instance lock.
  require('./main/service/reload-session.cjs').isolateReloadSession(app);
  app.whenReady().then(async () => {
    const { Preferences } = await import('./main/preferences/preferences.mjs');
    const { reloadLocalBuild } = await import('./main/service/local-service.mjs');
    const preferences = new Preferences(safeStorage);
    await preferences.load({ localOnly: true });
    const result = await reloadLocalBuild(preferences, { signal: AbortSignal.timeout(55000) });
    console.log(JSON.stringify(result));
    app.exit(0);
  }).catch((error) => {
    const code = /^[A-Z][A-Z0-9_]+$/.test(error?.message) ? error.message : 'LOCAL_SERVICE_RELOAD_FAILED';
    console.error(JSON.stringify({ status: 'failed', code }));
    app.exit(1);
  });
} else if (process.argv.includes('--create-shortcuts')) {
  app.whenReady().then(() => {
    if (process.platform !== 'win32') throw Error('This command creates Windows shortcuts.');
    require('./main/platform/windows-shell.cjs').createWindowsShell(app, shell).updateShortcuts({ create: true });
    app.exit(0);
  }).catch((error) => {
    console.error(error.message);
    app.exit(1);
  });
} else if (!app.requestSingleInstanceLock()) app.quit();
else startWorkbench().catch((error) => {
  console.error(error.message);
  app.quit();
});
