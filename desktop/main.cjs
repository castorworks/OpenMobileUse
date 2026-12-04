const { app } = require('electron');
const { startWorkbench } = require('./window.cjs');
if (process.argv.includes('--create-shortcuts')) {
  app.whenReady().then(() => {
    if (process.platform !== 'win32') throw Error('This command creates Windows shortcuts.');
    require('./windows-shell.cjs').updateShortcuts({ create: true });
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
