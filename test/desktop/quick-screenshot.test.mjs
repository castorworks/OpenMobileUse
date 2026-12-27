import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import sharp from 'sharp';
import { nativeText } from '../../desktop/main/i18n.mjs';
import { errorCode } from '../../desktop/main/workbench/requests.mjs';
import { canSaveDisplayedScreen, saveDisplayedScreen } from '../../desktop/renderer/devices/screenshot.mjs';

const png = await sharp({ create: { width: 17, height: 31, channels: 3, background: '#234567' } })
  .withMetadata().png().toBuffer();
const bytes = () => Uint8Array.from(png).buffer;

function preview() {
  let encode;
  const saves = [], calls = [], frame = { image: 'data:image/png;base64,' + png.toString('base64') };
  const state = { frame };
  const canvas = {
    width: 17, height: 31, hidden: false,
    getContext: () => ({ drawImage: (...args) => calls.push(args) }),
    toBlob(callback, type) {
      const snapshot = new Blob([png], { type });
      encode = () => callback(snapshot);
    },
  };
  const shot = {
    complete: true, naturalWidth: 17, naturalHeight: 31, currentSrc: frame.image,
    ownerDocument: { createElement: name => { assert.equal(name, 'canvas'); return canvas; } },
  };
  const nodes = { 'live-screen': canvas, shot, screen: { hidden: true } };
  const ui = {
    $: id => nodes[id], selected: 'phone', state: () => state,
    devices: [{ id: 'phone', available: true }, { id: 'other', available: true }],
    api: { saveScreenshot: async image => { saves.push(image); return true; } },
    live: { streaming: true, displayedStream: 'stream' },
  };
  const pause = () => {
    ui.live = { streaming: false };
    canvas.hidden = true;
    nodes.screen.hidden = false;
    ui.displayedFrame = state.frame;
  };
  return { ui, state, canvas, shot, pause, saves, calls, encode: () => encode() };
}

test('live screenshots freeze the displayed frame immediately without requesting a new device capture', async () => {
  const { ui, saves, canvas, encode } = preview();
  assert.equal(canSaveDisplayedScreen(ui), true);
  const saving = saveDisplayedScreen(ui);
  // The underlying decoder may have delivered another frame during encoding.
  canvas.width = 31;
  canvas.height = 17;
  encode();
  assert.equal(await saving, true);
  assert.deepEqual(saves, [bytes()]);
  ui.live.displayedStream = undefined;
  assert.equal(canSaveDisplayedScreen(ui), false);
  await assert.rejects(saveDisplayedScreen(ui), /SCREENSHOT_UNAVAILABLE/);
  assert.equal(canSaveDisplayedScreen({ ...ui, $: () => undefined }), false);
  assert.equal(canSaveDisplayedScreen({ ...ui, $: () => ({}) }), false);
});

test('paused screenshots use the loaded source image without overlay markers or CSS scaling', async () => {
  const { ui, shot, pause, canvas, encode, calls, saves } = preview();
  pause();
  canvas.width = canvas.height = 0;
  assert.equal(canSaveDisplayedScreen(ui), true);
  const saving = saveDisplayedScreen(ui);
  assert.deepEqual([canvas.width, canvas.height], [17, 31]);
  assert.deepEqual(calls, [[shot, 0, 0]]);
  encode();
  assert.equal(await saving, true);
  assert.deepEqual(saves, [bytes()]);
  for (const patch of [{ complete: false }, { naturalWidth: 0 }, { naturalHeight: 0 },
    { naturalWidth: 8000, naturalHeight: 8000 }, { currentSrc: 'old' }]) {
    const original = { ...shot };
    Object.assign(shot, patch);
    assert.equal(canSaveDisplayedScreen(ui), false);
    Object.assign(shot, original);
  }
  ui.displayedFrame = null;
  assert.equal(canSaveDisplayedScreen(ui), false);
});

test('stale, offline and switched previews never reach the save dialog', async () => {
  for (const [paused, change] of [
    [false, ui => { ui.selected = 'other'; }],
    [false, ui => { ui.live.displayedStream = 'new'; }],
    [false, ui => { ui.devices[0].available = false; }],
    [false, ui => { ui.model = { connectionStatus: 'offline' }; }],
    [true, ui => { ui.state().frame = { ...ui.state().frame }; }],
    [true, ui => { ui.state().blockedReason = 'SENSITIVE_OR_BLOCKED_SCREEN'; }],
  ]) {
    const { ui, pause, saves, encode } = preview();
    if (paused) pause();
    const saving = saveDisplayedScreen(ui);
    change(ui);
    encode();
    await assert.rejects(saving, /SCREENSHOT_UNAVAILABLE/);
    assert.deepEqual(saves, []);
  }
});

async function bridge(t, language = 'en') {
  const dir = await mkdtemp(join(tmpdir(), 'omu-shot-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  let handler, api;
  const dialogs = [];
  const webContents = { mainFrame: { url: 'file:///workbench/index.html' } };
  const window = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const result = { canceled: true };
  const electron = {
    ipcMain: { on() {}, handle(name, fn) { assert.equal(name, 'omu:request'); handler = fn; } },
    ipcRenderer: { invoke: async (name, ...args) => {
      assert.equal(name, 'omu:request');
      return handler(event, ...args);
    } },
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'omu'); api = value; } },
    dialog: { async showSaveDialog(owner, options) {
      assert.equal(owner, window);
      dialogs.push(options);
      return result;
    } },
  };
  const entry = new URL('../../desktop/main/ipc/requests.cjs', import.meta.url);
  const load = createRequire(entry);
  const scope = { module: { exports: {} }, require: id => id === 'electron' ? electron : load(id), Buffer, ArrayBuffer };
  runInNewContext(await readFile(entry, 'utf8'), scope);
  scope.module.exports.registerRequests({
    window, pageURL: event.senderFrame.url, text: key => nativeText(language, key), errorCode,
  });
  runInNewContext(await readFile(new URL('../../desktop/preload.cjs', import.meta.url), 'utf8'), {
    require: () => electron, window: { addEventListener() {} },
  });
  return { dir, dialogs, window, event, api, result, handler };
}

test('the native dialog is the only destination source and does not overwrite or leak metadata', async t => {
  const { api, dialogs, result, dir } = await bridge(t, 'zh-CN');
  assert.equal(await api.saveScreenshot(bytes()), false);
  assert.equal(dialogs[0].title, '保存手机截图');
  assert.match(dialogs[0].defaultPath, /^手机截图-[^:/\\]+\.png$/);
  assert.equal(dialogs[0].filters[0].extensions.join(), 'png');
  assert.deepEqual(await readdir(dir), []);
  result.canceled = false;
  result.filePath = join(dir, '手机截图');
  assert.equal(await api.saveScreenshot(bytes()), true);
  const saved = await readFile(result.filePath + '.png');
  const metadata = await sharp(saved).metadata();
  assert.deepEqual([metadata.format, metadata.width, metadata.height, metadata.exif], ['png', 17, 31, undefined]);
  assert.deepEqual(await sharp(saved).raw().toBuffer(), await sharp(png).raw().toBuffer());
  result.filePath = join(dir, 'existing.PNG');
  await writeFile(result.filePath, 'unchanged');
  await assert.rejects(api.saveScreenshot(bytes()), /SCREENSHOT_EXISTS/);
  assert.equal(await readFile(result.filePath, 'utf8'), 'unchanged');
  result.filePath = join(dir, 'wrong.txt');
  await assert.rejects(api.saveScreenshot(bytes()), /SCREENSHOT_PNG_REQUIRED/);
  assert.equal((await readdir(dir)).length, 2);
});

test('IPC validates workbench origin, PNG bytes and dimensions before opening the dialog', async t => {
  const { handler, api, event, dialogs, window, dir, result } = await bridge(t);
  await assert.rejects(handler({ ...event, sender: {} }, 'saveScreenshot', bytes()), /Invalid workbench request/);
  await assert.rejects(handler({ ...event, senderFrame: { ...event.senderFrame } }, 'saveScreenshot', bytes()),
    /Invalid workbench request/);
  await assert.rejects(api.saveScreenshot(bytes(), join(dir, 'injected.png')), /SCREENSHOT_UNAVAILABLE/);
  const large = bytes();
  new DataView(large).setUint32(16, 32_000_000);
  for (const bad of [null, 'x.png', new ArrayBuffer(48), bytes().slice(0, 60), large, new ArrayBuffer(32 * 1024 * 1024 + 1)])
    await assert.rejects(api.saveScreenshot(bad), /INVALID_PNG/);
  assert.equal(dialogs.length, 0);
  result.canceled = false;
  result.filePath = join(dir, 'gone.png');
  const save = api.saveScreenshot(bytes());
  window.isDestroyed = () => true;
  await assert.rejects(save, /SCREENSHOT_UNAVAILABLE/);
  assert.deepEqual(await readdir(dir), []);
});
