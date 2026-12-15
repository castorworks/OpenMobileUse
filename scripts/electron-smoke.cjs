const assert = require('node:assert/strict');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');

app.disableHardwareAcceleration();
app.dock?.hide();
const desktop = join(__dirname, '..', 'desktop');

async function smoke() {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(desktop, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  const calls = [];
  let scans = 0, captures = 0;
  const success = value => ({ ok: true, value });
  // Use the real preload and renderer with a closed set of local IPC replies.
  // Starting the normal main process would discover the user's daemon and devices.
  ipcMain.handle('omu:request', (_event, name, ...args) => {
    calls.push(name);
    if (name === 'config') return success({
      mode: 'local', language: 'en', local: true, connectionStatus: 'online', serviceWarning: 'SERVICE_BUILD_MISMATCH',
    });
    if (name === 'devices') return success({
      devices: scans++ ? [{ id: 'phone', model: 'Fixture', available: true, platform: 'harmony' }] : [],
      unavailable: [],
    });
    if (name === 'history') return success({ history: [
      { id: 'script', mode: 'script', title: 'Example', status: 'succeeded', summaryOnly: true },
    ] });
    if (name === 'refresh') return success({ frame: {
      image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      observedAt: new Date().toISOString(), controls: [], observationId: 'token',
      blockedReason: captures++ ? undefined : 'DEVICE_LOCKED',
    } });
    if (name === 'library') return success([{ id: 'chat', title: 'Fixture', stepCount: 0 }]);
    if (name === 'conversation') {
      const turn = args[2] ? 1 : 2;
      return success({
        id: 'chat', revision: '1', nextCursor: turn === 2 ? 'older' : undefined, turns: [
          { turn, runId: 'chat-' + turn, user: 'Read screen', assistant: 'Paused', status: 'needs_review', replyRequested: false },
        ],
      });
    }
    if (name === 'scripts') return success([]);
    if (name === 'runDetails')
      return success({ events: [{ name: 'Verify ' + args[1], status: 'observed' }] });
    return { ok: false, error: 'UNEXPECTED_SMOKE_REQUEST' };
  });
  await window.loadFile(join(desktop, 'index.html'));
  const evaluate = code => window.webContents.executeJavaScript(code);
  const check = async code => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (await evaluate(code)) return;
      await sleep(50);
    }
    throw Error('Workbench renderer failed check ' + code + ' IPC calls ' + JSON.stringify(calls));
  };
  await check(`
      typeof window.omu?.devices === 'function' &&
      typeof window.require === 'undefined' &&
      typeof t === 'function' &&
      document.getElementById('scan-status').textContent === t('noDevices') &&
      !document.getElementById('scan').disabled
  `);
  assert.deepEqual(calls, ['config', 'devices']);
  await check("$('service-warning').textContent.includes('different build')");
  await evaluate("$('scan').click()");
  await check("$('manual-hint').textContent.includes('DEVICE_LOCKED') && $('back').disabled && !$('refresh').disabled");
  await evaluate("$('refresh').click()");
  await check("!$('back').disabled");
  await evaluate("$('chats').value = 'chat'; $('chats').dispatchEvent(new Event('change'))");
  await check("!$('older-turns').hidden && !!$('transcript').querySelector('[data-status=needs_review]')");
  assert.ok(!calls.includes('runDetails'));
  await evaluate("$('transcript').querySelector('summary').click()");
  await check("$('transcript').textContent.includes('Verify chat-2')");
  await evaluate("$('older-turns').click()");
  await check("$('transcript').children.length === 2 && $('older-turns').hidden && !!$('transcript').querySelector('details[open]')");
  await evaluate("$('script-mode').click(); $('journal-toggle').click()");
  await check("$('events').textContent.includes('Verify script')");
  assert.equal(calls.filter(name => name === 'runDetails').length, 2);
  assert.equal(window.isVisible(), false);
}

smoke().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
