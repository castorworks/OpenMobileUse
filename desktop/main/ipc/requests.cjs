const { clipboard, dialog, ipcMain, shell } = require('electron');
const { writeFile, open } = require('node:fs/promises');
const { extname, isAbsolute } = require('node:path');

async function screenshotPng(bytes) {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > 32 * 1024 * 1024) throw Error('INVALID_PNG');
  const image = Buffer.from(bytes);
  if (image.length < 45 || image.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452')
    throw Error('INVALID_PNG');
  // Decode and re-encode only the pixels. Never write opaque bytes, private
  // metadata or a renderer-provided file name to the selected destination.
  try {
    const sharp = require('sharp');
    return await sharp(image, { limitInputPixels: 16_777_216, failOn: 'error' }).png().toBuffer();
  } catch { throw Error('INVALID_PNG'); }
}

function registerRequests({ window, pageURL, workbench, text, updateMenu, configureHost, chooseAndroidSdk, setupHosSdk, errorCode }) {
  const resources = {
    android: 'https://developer.android.com/studio',
    ios: 'https://apps.apple.com/app/xcode/id497799835',
    harmony: 'https://developer.huawei.com/consumer/cn/deveco-studio/',
  };
  const methods = [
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
  ];
  const trusted = event => window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === pageURL;
  let savingScreenshot = false;
  ipcMain.on('omu:live-preview-ack', (event, streamId) => {
    if (trusted(event)) workbench.live?.ack(streamId);
  });
  ipcMain.handle('omu:request', async (event, name, ...args) => {
    if (!trusted(event) || !methods.includes(name))
      throw Error('Invalid workbench request');
    try {
      if (name === 'saveScreenshot') {
        if (savingScreenshot || args.length !== 1) throw Error('SCREENSHOT_UNAVAILABLE');
        savingScreenshot = true;
        try {
          const image = await screenshotPng(args[0]);
          if (!trusted(event)) throw Error('SCREENSHOT_UNAVAILABLE');
          const file = await dialog.showSaveDialog(window, {
            title: text('saveScreenshotTitle'),
            defaultPath: text('screenshotName') + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png',
            filters: [{ name: 'PNG', extensions: ['png'] }],
          });
          if (file.canceled) return { ok: true, value: false };
          if (!trusted(event) || !file.filePath || !isAbsolute(file.filePath)) throw Error('SCREENSHOT_UNAVAILABLE');
          const path = extname(file.filePath) ? file.filePath : file.filePath + '.png';
          if (extname(path).toLowerCase() !== '.png') throw Error('SCREENSHOT_PNG_REQUIRED');
          try { await writeFile(path, image, { flag: 'wx', mode: 0o600, flush: true }); }
          catch (error) { throw Error(error.code === 'EEXIST' ? 'SCREENSHOT_EXISTS' : 'SCREENSHOT_SAVE_FAILED'); }
          return { ok: true, value: true };
        } finally { savingScreenshot = false; }
      }
      if (name === 'liveKeyboard') {
        await workbench.liveKeyboard(args[0], args[1], args[2], {
          isFocused: () => trusted(event) && window.isFocused(),
        });
        return { ok: true };
      }
      if (name === 'liveClipboard') {
        // Only a successful skill-recording paste has a text receipt.
        const value = await workbench.liveClipboard(args[0], args[1], args[2], {
          isFocused: () => trusted(event) && window.isFocused(),
          readText: () => clipboard.readText(),
          writeText: value => clipboard.writeText(value),
        });
        return { ok: true, value };
      }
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
      if (name === 'importGuide') {
        const file = await dialog.showOpenDialog(window, {
          title: text('openGuideTitle'), properties: ['openFile'],
          filters: [{ name: 'SKILL.md', extensions: ['md'] }],
        });
        if (file.canceled) return { ok: true, value: null };
        const handle = await open(file.filePaths[0], 'r');
        try {
          return { ok: true, value: await workbench.importGuide(handle) };
        } finally { await handle.close(); }
      }
      if (name === 'exportGuide') {
        const markdown = workbench.exportGuide(args[0]);
        const file = await dialog.showSaveDialog(window, {
          title: text('saveGuideTitle'), defaultPath: 'SKILL.md',
          filters: [{ name: 'SKILL.md', extensions: ['md'] }],
        });
        if (!file.canceled) await writeFile(file.filePath, markdown, { mode: 0o600 });
        return { ok: true, value: !file.canceled };
      }
      if (name === 'exportRecording') {
        const file = await dialog.showSaveDialog(window, {
          title: text('saveRecordingTitle'), defaultPath: 'recording.json',
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (file.canceled) return { ok: true, value: false };
        const content = await workbench.exportRecording(...args);
        await writeFile(file.filePath, content, { flag: 'wx', mode: 0o600, flush: true });
        return { ok: true, value: true };
      }
      if (name === 'reviewRecording') {
        const file = await dialog.showOpenDialog(window, {
          title: text('openRecordingTitle'), properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json'] }],
        });
        if (file.canceled) return { ok: true, value: null };
        const handle = await open(file.filePaths[0], 'r');
        try { return { ok: true, value: await workbench.reviewRecording(handle, ...args) }; }
        finally { await handle.close(); }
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
