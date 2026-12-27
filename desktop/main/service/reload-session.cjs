const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

function isolateReloadSession(app, owner = process) {
  const directory = mkdtempSync(join(tmpdir(), 'omu-desktop-reload-'));
  // Remove only this worker's temporary Chromium cache.
  owner.once('exit', () => {
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { console.warn('LOCAL_SERVICE_RELOAD_CACHE_CLEANUP_FAILED'); }
  });
  // Windows safeStorage needs the workbench's original sessionData and
  // userData. Redirect Chromium's disk cache alone before app readiness.
  app.commandLine.appendSwitch('disk-cache-dir', directory);
  app.commandLine.appendSwitch('disable-http-cache');
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  app.commandLine.appendSwitch('disable-application-cache');
  app.disableHardwareAcceleration();
}

module.exports = { isolateReloadSession };
