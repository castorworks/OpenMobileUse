const assert = require('node:assert/strict');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');
const { app, nativeImage, dialog } = require('electron');

app.disableHardwareAcceleration();
app.dock?.hide();
const desktop = process.argv.at(-1);
const { createWorkbenchWindow, entry } = require(join(desktop, 'main', 'window.cjs'));

async function smoke() {
  await app.whenReady();
  const { SkillTargets } = await import(pathToFileURL(join(desktop, 'main/workbench/skill-targets.mjs')));
  const targets = new SkillTargets();
  const calls = [];
  const errors = [];
  const acknowledged = [];
  const gestures = [];
  const systemKeys = [];
  const touches = [];
  const clipboardCommands = [];
  const keyboardCommands = [];
  const renamed = [];
  const deleted = [];
  const firstTap = Promise.withResolvers();
  const firstDown = Promise.withResolvers();
  const size = { width: 320, height: 640 };
  let liveId;
  let scans = 0, captures = 0;
  let monitoredScreen;
  const phone = { id: 'phone', model: 'Fixture', available: true, platform: 'harmony' };
  const guide = { id: '860be846-a743-418a-8a9d-1df482752236', version: 1, name: 'Search contacts',
    description: 'Find a contact', platforms: ['harmony'], keywords: ['contact'] };
  const markdown = '---\nname: Search contacts\ndescription: Find a contact\nplatforms: [harmony]\n---\nCheck for a unique contact.';
  let savedGuide, guidedChat;
  let awake = false, override = 'inherit';
  let service = {
    endpoint: 'https://example.com/v1', model: 'model-a', hasKey: true, allowImages: false,
    modelFromEnv: false, imagesFromEnv: false, contextFromEnv: false, profilesFromEnv: false,
  };
  const modelProfiles = () => [{ id: 'default', allowsImages: service.allowImages }];
  const solid = shade => nativeImage.createFromBitmap(
    Buffer.alloc(size.width * size.height * 4, Buffer.from([shade, shade, shade, 255])), size);
  const frame = () => ({
    image: solid(40).toDataURL(),
    observedAt: new Date().toISOString(), controls: [], observationId: 'token',
  });
  function sendPicture(shade, format = 'png') {
    const picture = solid(shade);
    window.webContents.send('omu:live-preview', {
      type: 'livePreview', device: 'phone', streamId: liveId, format,
      data: format === 'png' ? picture.toPNG() : picture.toJPEG(95),
    });
  }
  function sendVideo(lighter) {
    // Two 64 × 128 solid gray H.264 IDRs (x264 baseline, SEI omitted).
    // Decode via the actual Electron WebCodecs path used for native control.
    const data = Buffer.from('000000016742c00ad90411b011000003000100000300328f1226480000000168cb83cb2000000165888404bc98a000' +
      (lighter ? '2b11' : '21bf') + '2727275d75d75d75d75d75d75d75d75d75d75d75d75d75d780', 'hex');
    window.webContents.send('omu:live-preview', {
      type: 'livePreview', device: 'phone', streamId: liveId, format: 'h264', keyFrame: true, data,
    });
  }
  // Exercise the production window, IPC handlers, preload and renderer without
  // discovering the user's daemon, devices, saved settings or shortcuts.
  const replies = {
    config: () => ({
      mode: 'local', language: 'en', local: true, connectionStatus: 'online', serviceWarning: 'SERVICE_BUILD_MISMATCH',
    }),
    setLanguage: language => ({ language }),
    serviceSettings: () => service,
    saveSettings(settings) {
      assert.equal(settings.mode, 'local');
      assert.equal(settings.useImages, true);
      assert.deepEqual(settings.service, {
        endpoint: service.endpoint, model: 'model-b', contextTokens: 8192, key: '', clearKey: false, allowImages: true,
      });
      service = { ...service, model: 'model-b', contextTokens: 8192, allowImages: true };
      return { mode: 'local', local: true, modelProfiles: modelProfiles(), useImages: true, connectionStatus: 'online' };
    },
    assertLocalHost() {},
    devices: mode => mode === 'monitor' ? {
      devices: scans > 1 ? [{ ...phone, screenState: monitoredScreen }] : [],
    } : ({
      devices: scans++ ? [phone] : [],
      supportsAntiIdle: scans > 1, supportsMonitor: true,
      unavailable: [], modelProfiles: modelProfiles(),
    }),
    antiIdle(change) {
      if (change?.deviceId) {
        assert.equal(change.deviceId, 'phone');
        override = change.mode;
      } else if (change) awake = change.mode === 'on';
      const enabled = override === 'inherit' ? awake : override === 'on';
      return { enabled: awake, canEdit: true, canEditGlobal: true,
        devices: [{ id: 'phone', mode: override, status: enabled ? 'active' : 'off' }] };
    },
    history: () => ({ history: [] }),
    livePreview(device, streamId, stillOnly) {
      if (!device) {
        assert.equal(streamId, liveId);
        liveId = undefined;
        return;
      }
      assert.equal(device, 'phone');
      assert.equal(stillOnly, false);
      assert.ok(streamId);
      liveId = streamId;
      sendPicture(40);
    },
    async liveAction(device, streamId, step, width, height, chatId, revision, displayedFrame, recordSkill) {
      assert.equal(device, 'phone');
      assert.equal(streamId, liveId);
      assert.deepEqual({ width, height }, size);
      assert.equal(chatId, undefined);
      assert.equal(revision, undefined);
      if (recordSkill) {
        assert.equal(step.action, 'tap');
        return { result: { status: 'succeeded', skillStep: { action: 'tap', id: 'search', inApp: 'demo.app' } } };
      }
      if (gestures.length < 5) assert.equal(displayedFrame, gestures.length === 0 ? 1 : 2);
      gestures.push(step);
      if (gestures.length === 1) await firstTap.promise;
      return { result: { action: step.action, status: 'succeeded' } };
    },
    async liveTouch(device, streamId, input) {
      assert.equal(device, 'phone');
      assert.equal(streamId, liveId);
      assert.equal(input.width, 64);
      assert.equal(input.height, 128);
      assert.ok(input.gestureId);
      touches.push(input);
      if (touches.length === 1) await firstDown.promise;
      return {};
    },
    async liveClipboard(device, streamId, input, host) {
      assert.equal(device, 'phone');
      assert.equal(streamId, liveId);
      assert.equal(typeof host.readText, 'function');
      assert.equal(typeof host.writeText, 'function');
      // The hidden test window never reads or changes the user's clipboard.
      clipboardCommands.push(input);
      if (input.action === 'paste' && input.recordSkill === true) return { text: '粘贴内容' };
    },
    async liveKeyboard(device, streamId, input, host) {
      assert.equal(device, 'phone');
      assert.equal(streamId, liveId);
      assert.equal(host.readText, undefined);
      keyboardCommands.push(input);
    },
    identifySkillTap(bytes, point) {
      assert.ok(bytes instanceof ArrayBuffer);
      assert.equal(Buffer.from(bytes).readUInt32BE(16), 64);
      return targets.identify(bytes, point);
    },
    refresh() {
      captures++;
      return { frame: {
        ...frame(), blockedReason: 'DEVICE_LOCKED',
        ...(captures > 2 && { screenState: { power: 'asleep', lock: 'swipe' } }),
      } };
    },
    action(...args) {
      assert.equal(args[0], 'phone');
      if (['goHome', 'recentApps', 'back', 'dismissKeyboard'].includes(args[1].action)) {
        assert.ok(args.slice(2).every(arg => arg === undefined));
        systemKeys.push(args[1].action);
        return { result: { action: args[1].action, status: 'succeeded' }, frame: frame() };
      }
      if (args[5] === true) {
        assert.deepEqual(args.slice(1, 5), [{ action: 'input', text: 'Pattern', replace: true }, undefined, undefined, undefined]);
        return { result: { status: 'succeeded', skillStep: { ...args[1], id: 'query', inApp: 'demo.app' } } };
      }
      assert.deepEqual(args[1], { action: 'ensureDeviceReady' });
      assert.ok(args.slice(2).every(arg => arg === undefined));
      return { result: { action: 'ensureDeviceReady', status: 'succeeded' }, frame: frame() };
    },
    library: (_device, cursor) => ({
      items: (cursor === 'more' ? [{ id: 'beta', title: 'Beta' }] : [
        { id: 'chat', title: 'Fixture', stepCount: 2 },
        { id: 'alpha', title: 'Alpha' },
        { id: 'active', title: 'Active conversation', activeRunId: 'active-run' },
      ]).filter(row => !deleted.some(([, id]) => id === row.id)),
      nextCursor: cursor ? undefined : 'more',
    }),
    renameConversation(...args) {
      renamed.push(args);
      return { id: 'chat', title: args[2], stepCount: 2, revision: '2' };
    },
    deleteConversation(...args) {
      deleted.push(args);
      return { id: args[1] };
    },
    conversation(...args) {
      const turn = args[2] ? 1 : 2;
      return {
        id: 'chat', title: 'Fixture', recordingId: 'chat', stepCount: 2, revision: '1', nextCursor: turn === 2 ? 'older' : undefined, turns: [
          { turn, runId: 'chat-' + turn, user: 'Read screen', assistant: 'Paused', status: 'failed',
            reason: turn === 2 ? 'INPUT_NOT_VERIFIED' : 'SWIPE_NOT_DISPATCHED', replyRequested: false },
        ],
      };
    },
    listGuides() { return savedGuide ? [guide] : []; },
    learnGuide({ goal, recording, conversationId }) {
      if (conversationId) {
        assert.equal(goal, 'Fixture');
        assert.equal(conversationId, 'chat');
        assert.equal(recording, undefined);
      } else {
        assert.equal(goal, 'Find a contact');
        assert.equal(recording.platform, phone.platform);
        if (recording.steps.length === 5)
          assert.deepEqual(recording.steps.at(-1), { action: 'input', text: '粘贴内容录制测试', replace: false });
        else assert.deepEqual(recording.steps.map(step => step.action),
          recording.steps.length === 1 ? ['input'] : ['tap', 'input', 'check']);
      }
      return { markdown };
    },
    saveGuide(input) {
      assert.deepEqual(input, { markdown });
      return savedGuide = { ...guide, markdown };
    },
    getGuide({ id }) { assert.equal(id, guide.id); return savedGuide; },
    start(device, kind, choice) {
      assert.equal(device, phone.id);
      assert.equal(kind, 'chat');
      guidedChat = choice;
      return 'guided-chat';
    },
    runDetails: (_id, run) => ({ events: [
      { name: 'activity', message: 'Transient activity' },
      { name: '3 icon candidates', phase: 'iconLens', status: 'observed', durationMs: 241 },
      { name: 'deepseek-flash used the screenshot', phase: 'decision', status: 'observed', durationMs: 1700 },
      { name: 'Verify ' + run, status: 'observed' },
    ] }),
  };
  const workbench = Object.fromEntries(Object.entries(replies).map(([name, respond]) => [name, (...args) => {
    calls.push(name);
    return respond(...args);
  }]));
  workbench.live = {
    ack(id) { acknowledged.push(id); },
    stop() { liveId = undefined; },
  };
  let hosInstalls = 0;
  const window = createWorkbenchWindow({
    workbench,
    text: key => key,
    configureHost: () => ({ android: true, harmony: true, hosSdkInstalled: hosInstalls > 0, androidSetup: { supported: true } }),
    setupHosSdk() { hosInstalls++; },
    updateMenu() {},
    errorCode(error) { errors.push(error); return 'UNEXPECTED_SMOKE_REQUEST'; },
  });
  window.webContents.setBackgroundThrottling(false);
  await window.loadFile(entry);
  const evaluate = code => window.webContents.executeJavaScript(
    `(() => { const $ = id => document.getElementById(id); ${code} })()`,
  );
  const check = async (code, ready = () => true) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (errors.length) throw errors[0];
      if (ready() && await evaluate(`return (${code});`)) return;
      await sleep(50);
    }
    throw Error('Workbench renderer failed check ' + code + ' IPC calls ' + JSON.stringify(calls));
  };
  const checkPicture = (shade, count) => check(`
    !$('live-screen').hidden && $('screen').hidden && $('back').disabled &&
    !$('control').getClientRects().length && $('manual-hint').getClientRects().length &&
    !$('live-toggle').disabled && $('refresh').hidden &&
    Math.abs($('live-screen').getContext('2d').getImageData(0, 0, 1, 1).data[0] - ${shade}) < 10
  `, () => captures > 0 && acknowledged.length === count);
  const phoneBounds = () => evaluate(`
    return [$('canvas'), $('live-screen').hidden ? $('screen') : $('live-screen')].map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height];
    });
  `);
  const gesture = (button, fromX, fromY, toX = fromX, toY = fromY, ctrlKey = false) => evaluate(`
    const canvas = $('live-screen'), rect = canvas.getBoundingClientRect();
    const send = (type, x, y, buttons) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      button: ${button}, buttons, ctrlKey: ${ctrlKey},
      clientX: rect.left + x * rect.width, clientY: rect.top + y * rect.height,
    }));
    send('pointerdown', ${fromX}, ${fromY}, ${button === 2 ? 2 : 1});
    send('pointerup', ${toX}, ${toY}, 0);
  `);
  await check(`
      typeof window.omu?.devices === 'function' &&
      typeof window.require === 'undefined' &&
      typeof window.changeLanguage === 'undefined' &&
      document.getElementById('scan-status').textContent.includes('No devices found') &&
      getComputedStyle(document.querySelector('.shell')).display === 'grid' &&
      !document.getElementById('scan').disabled
  `);
  assert.deepEqual(calls, ['config', 'devices']);
  await check("$('phone-shortcuts').hidden");
  await check("$('anti-idle').hidden");
  await check("$('service-warning').textContent.includes('different build')");
  const connection = (serviceWarning, reconnected = false) => window.webContents.send('omu:event', {
    type: 'connection', reconnected,
    config: { mode: 'local', language: 'en', local: true, connectionStatus: 'online', serviceWarning },
  });
  connection('SERVICE_UPGRADE_PENDING');
  await check("$('service-warning').textContent.includes('reconnect automatically')");
  assert.equal(scans, 1);
  connection(undefined, true);
  await check("!$('service-warning').textContent");
  await checkPicture(40, 1);
  const initialBounds = await phoneBounds();
  const checkToolbar = () => check(`(() => {
    const toolbar = $('phone-shortcuts'), rect = toolbar.getBoundingClientRect();
    const phone = ($('live-screen').hidden ? $('screen') : $('live-screen')).getBoundingClientRect();
    const stage = toolbar.parentElement.getBoundingClientRect();
    const keys = [...toolbar.querySelectorAll('button')];
    return !toolbar.hidden && rect.width >= 36 && stage.right > rect.right && stage.bottom > rect.bottom &&
      phone.right + 4 < rect.left && phone.left > stage.left && rect.top > stage.top &&
      keys.length === 5 && keys.every(b => b.title && b.getAttribute('aria-label') &&
        b.getBoundingClientRect().height >= 26 && b.getBoundingClientRect().bottom <= rect.bottom);
  })()`);
  await checkToolbar();
  const firstLiveId = liveId;
  monitoredScreen = { power: 'awake', lock: 'swipe' };
  await check("$('devices').textContent.includes('Swipe to unlock')");
  monitoredScreen = { power: 'awake', lock: 'unlocked' };
  await check("$('devices').textContent.includes('Ready')");
  assert.equal(liveId, firstLiveId);
  assert.equal(captures, 1);
  monitoredScreen = undefined;
  await check("!$('anti-idle').hidden && $('awake-mode').value === 'inherit' && !$('awake-global').checked");
  await evaluate("$('awake-global').click()");
  await check("$('awake-global').checked && $('awake-status').dataset.state === 'active'");
  await evaluate("$('awake-mode').value = 'off'; $('awake-mode').dispatchEvent(new Event('change'))");
  await check("$('awake-global').checked && $('awake-mode').value === 'off' && $('awake-status').dataset.state === 'off'");
  await evaluate("$('awake-global').click()");
  await check("!$('awake-global').checked && !$('awake-global').disabled && $('awake-mode').value === 'off'");
  sendPicture(225, 'jpeg');
  await checkPicture(225, 2);
  assert.deepEqual(await phoneBounds(), initialBounds);
  await check("$('foreground').textContent === 'MJPEG' && $('frame-time').textContent === 'Live'");
  assert.deepEqual(acknowledged, [firstLiveId, firstLiveId]);
  assert.equal(captures, 1);
  await evaluate("$('live-toggle').click()");
  await check("$('live-screen').hidden && !$('screen').hidden && !$('refresh').hidden && !$('live-toggle').disabled && $('control').getClientRects().length");
  assert.equal(liveId, undefined);
  assert.equal(captures, 2);
  await check("$('manual-hint').textContent.includes('DEVICE_LOCKED') && $('back').disabled && !$('refresh').disabled");
  await check("$('quick-back').disabled && $('quick-home').disabled && $('quick-screenshot').disabled");
  await check("$('shot').naturalWidth && $('screen').style.width");
  assert.deepEqual(await phoneBounds(), initialBounds);
  await check("$('prepare-device').hidden");
  await check("!$('scan').disabled");
  await evaluate("$('scan').click()");
  await check("!$('scan').disabled");
  assert.equal(scans, 3);
  await evaluate("$('refresh').click()");
  await check("!$('prepare-device').hidden && !$('prepare-device').disabled && $('swipe-mode').disabled && $('back').disabled");
  await check("$('devices').textContent.includes('Swipe to unlock')");
  assert.ok(!calls.includes('action'));
  await evaluate("$('prepare-device').click()");
  await check("!$('back').disabled && $('prepare-device').hidden && $('notice').textContent.includes('phone is ready')");
  assert.ok(await evaluate("return $('input').getBoundingClientRect().bottom <= $('phone-tools').getBoundingClientRect().bottom"));
  assert.equal(calls.filter(name => name === 'action').length, 1);
  await check("!$('quick-screenshot').disabled && !$('quick-home').disabled");
  await checkToolbar();
  await evaluate("$('live-toggle').click()");
  await checkPicture(40, 3);
  await check("!$('quick-screenshot').disabled && !$('quick-home').disabled && !$('quick-back').disabled");
  const saveDialog = dialog.showSaveDialog;
  let snapshot;
  dialog.showSaveDialog = async (_parent, options) => {
    snapshot = options.defaultPath;
    return { canceled: true };
  };
  try {
    await evaluate("$('quick-screenshot').click()");
    await check("!$('quick-screenshot').disabled", () => !!snapshot);
    assert.match(snapshot, /\.png$/);
  } finally { dialog.showSaveDialog = saveDialog; }
  for (const key of ['home', 'recents', 'back', 'keyboard']) {
    const count = systemKeys.length + 1;
    await evaluate(`$('quick-${key}').click()`);
    await check("!$('quick-home').disabled && !$('live-screen').hidden", () => systemKeys.length === count);
  }
  assert.deepEqual(systemKeys, ['goHome', 'recentApps', 'back', 'dismissKeyboard']);
  await checkToolbar();
  assert.deepEqual(await phoneBounds(), initialBounds);
  assert.notEqual(liveId, firstLiveId);
  assert.equal(acknowledged.at(-1), liveId);
  const resumed = liveId;
  const received = count => check(`
    !$('live-toggle').disabled && !$('live-screen').hidden && $('live-screen').getAttribute('aria-disabled') === 'false'
  `, () => gestures.length === count);
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} vs ${expected}`);
  await gesture(0, 0.25, 0.75);
  await check("$('live-toggle').disabled", () => gestures.length === 1);
  assert.equal(gestures[0].action, 'tap');
  close(gestures[0].x, 0.25);
  close(gestures[0].y, 0.75);
  // The image must keep advancing while a gesture is pending. Extra clicks
  // during that interval must not be queued against the next screen.
  await gesture(0, 0.5, 0.5);
  sendPicture(170, 'jpeg');
  await check("$('live-screen').getContext('2d').getImageData(0, 0, 1, 1).data[0] > 160",
    () => acknowledged.length === 4);
  firstTap.resolve();
  await received(1);
  await gesture(0, 0.3, 0.8, 0.7, 0.2);
  await received(2);
  assert.equal(gestures[1].action, 'swipe');
  close(gestures[1].fromX, 0.3);
  close(gestures[1].fromY, 0.8);
  close(gestures[1].toX, 0.7);
  close(gestures[1].toY, 0.2);
  await gesture(2, 0.5, 0.5);
  await received(3);
  assert.deepEqual(gestures[2], { action: 'back' });
  await gesture(0, 0.5, 0.5, 0.5, 0.5, true); // macOS Control-click
  await received(4);
  assert.deepEqual(gestures[3], { action: 'back' });
  await evaluate(`
    const canvas = $('live-screen'), rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
  `);
  await received(5);
  assert.equal(gestures[4].action, 'swipe');
  assert.ok(gestures[4].fromY > gestures[4].toY);
  assert.equal(liveId, resumed);
  assert.equal(calls.filter(name => name === 'livePreview').length, 3);
  assert.equal(captures, 3);
  const nativeTouch = (enabled, clipboard = false) => window.webContents.send('omu:live-preview', {
    type: 'livePreview', device: 'phone', streamId: liveId, nativeTouch: enabled, clipboard, keyboard: clipboard,
  });
  const pointer = (type, x, y) => evaluate(`
    const canvas = $('live-screen'), rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('${type}', {
      bubbles: true, cancelable: true, pointerId: 2, pointerType: 'mouse', isPrimary: true,
      button: ${type === 'pointermove' ? -1 : 0}, buttons: ${type === 'pointerup' ? 0 : 1},
      clientX: rect.left + ${x} * rect.width, clientY: rect.top + ${y} * rect.height,
    }));
  `);
  nativeTouch(true, true);
  sendVideo(false);
  await checkPicture(120, 5);
  assert.deepEqual(await phoneBounds(), initialBounds);
  await check("$('foreground').textContent === 'H.264' && $('manual-hint').textContent.includes('hold or drag')");
  // Each phase must reach the main process before release, even when the
  // down response is still pending. The picture can change under the drag.
  await pointer('pointerdown', 0.2, 0.85);
  await check('true', () => touches.length === 1);
  // A multi-line status and additional controls must not move the target mid-drag.
  const overflow = await evaluate(`
    const tools = $('phone-tools');
    $('notice').hidden = $('manual-record-label').hidden = $('review-action').hidden = false;
    $('notice').textContent = '操作目标或前台窗口已变化，请核对当前画面。(STALE_OBSERVATION)'.repeat(4);
    $('review-action').textContent = 'Review the current screen before continuing';
    return [tools.scrollHeight > tools.clientHeight, tools.scrollWidth > tools.clientWidth];
  `);
  assert.deepEqual(overflow, [true, false]);
  assert.deepEqual(await phoneBounds(), initialBounds);
  await pointer('pointermove', 0.4, 0.6);
  await check('true', () => touches.length === 2);
  assert.deepEqual(touches.map(item => item.phase), ['down', 'move']);
  await evaluate(`
    $('notice').hidden = $('manual-record-label').hidden = $('review-action').hidden = true;
    $('notice').textContent = $('review-action').textContent = '';
  `);
  sendVideo(true);
  await checkPicture(190, 6);
  assert.deepEqual(await phoneBounds(), initialBounds);
  firstDown.resolve();
  await pointer('pointerup', 0.75, 0.2);
  await check('true', () => touches.length === 3);
  assert.deepEqual(touches.map(item => item.phase), ['down', 'move', 'up']);
  assert.deepEqual(touches.map(item => item.frame), [3, 3, 4]);
  const shortcut = (keyCode, modifier) => {
    for (const type of ['keyDown', 'keyUp'])
      window.webContents.sendInputEvent({ type, keyCode, modifiers: modifier ? [modifier] : [] });
  };
  await check("document.activeElement === $('live-keyboard') && $('live-screen').hasAttribute('aria-keyshortcuts')");
  await assert.rejects(evaluate("return window.omu.liveClipboard('phone', 'forged', { action: 'paste' })"),
    /CLIPBOARD_UNAVAILABLE/);
  shortcut('C', 'control');
  await check("!$('live-toggle').disabled", () => clipboardCommands.length === 1);
  shortcut('V', process.platform === 'darwin' ? 'meta' : 'control');
  await check("!$('live-toggle').disabled", () => clipboardCommands.length === 2);
  window.webContents.sendInputEvent({ type: 'char', keyCode: 'a' });
  await check("$('live-keyboard').value === ''", () => keyboardCommands.length === 1);
  shortcut('Backspace');
  await check('true', () => keyboardCommands.length === 2);
  await window.webContents.insertText('中文');
  await check("$('live-keyboard').value === ''", () => keyboardCommands.length === 3);
  shortcut('A', process.platform === 'darwin' ? 'meta' : 'control');
  await check('true', () => keyboardCommands.length === 4);
  assert.deepEqual(keyboardCommands, [
    { action: 'type', text: 'a' }, { action: 'key', key: 'Backspace' },
    { action: 'type', text: '中文' }, { action: 'key', key: 'SelectAll' },
  ].map(command => ({ ...command, width: 64, height: 128, frame: 4 })));
  await evaluate("$('prompt').focus()");
  await window.webContents.insertText('local');
  await check("$('prompt').value.endsWith('local')");
  assert.equal(keyboardCommands.length, 4);
  await evaluate("$('prompt').value = ''; $('prompt').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate(`
    const event = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true });
    return $('prompt').dispatchEvent(event);
  `), true);
  assert.deepEqual(clipboardCommands, ['copy', 'paste'].map(action => ({ action, width: 64, height: 128, frame: 4 })));
  assert.ok(touches.every(item => item.gestureId === touches[0].gestureId));
  for (const [i, [x, y]] of [[0.2, 0.85], [0.4, 0.6], [0.75, 0.2]].entries()) {
    close(touches[i].x, x);
    close(touches[i].y, y);
  }
  await pointer('pointerdown', 0.5, 0.5);
  await check('true', () => touches.length === 4);
  nativeTouch(false);
  await check('true', () => touches.length === 5);
  assert.equal(touches[4].phase, 'cancel');
  assert.equal(touches[4].gestureId, touches[3].gestureId);
  assert.notEqual(touches[3].gestureId, touches[0].gestureId);
  await pointer('pointerup', 0.5, 0.5);
  sendPicture(40);
  await checkPicture(40, 7);
  assert.equal(touches.length, 5);
  assert.equal(gestures.length, 5);
  assert.equal(liveId, resumed);
  await evaluate("$('chats').value = 'chat'; $('chats').dispatchEvent(new Event('change'))");
  await check("!$('older-turns').hidden && !!$('transcript').querySelector('[data-status=failed]')");
  assert.ok(!calls.includes('runDetails'));
  await evaluate("$('transcript').querySelector('summary').click()");
  await check("$('transcript').textContent.includes('Verify chat-2')");
  await check(`$('transcript').querySelector('.event-detail .phase-label')?.textContent === 'IconLens' &&
    $('transcript').querySelector('.phase-time')?.textContent.includes('241') &&
    $('transcript').textContent.includes('deepseek-flash') && !$('transcript').textContent.includes('Transient activity')`);
  await evaluate("$('older-turns').click()");
  await check("$('transcript').children.length === 2 && $('older-turns').hidden && !!$('transcript').querySelector('details[open]')");
  await check("$('transcript').textContent.includes('Result unconfirmed') && $('transcript').textContent.includes('Turn incomplete')");
  assert.equal(calls.filter(name => name === 'runDetails').length, 1);
  await check("!$('script-mode') && !('skills' in window.omu) && !('exportSkill' in window.omu)");
  await evaluate("$('model-settings').click()");
  await check("$('dialog').open && !$('model-content').hidden && $('platforms').children.length === 2");
  await evaluate("$('host-setup').open = true");
  await check(`
    $('platforms').lastElementChild.textContent.includes('18 MB') &&
    $('platforms').lastElementChild.querySelector('button').textContent === 'Install HOScrcpy'
  `);
  await check("!$('service-editor').hidden && $('service-model').value === 'model-a' && !$('service-key').value");
  await evaluate("$('use-images').click()");
  await check("$('save-key').disabled && $('save-restart').disabled && $('images-hint').dataset.tone === 'warning'");
  await evaluate(`
    $('service-images').click();
    $('service-model').value = 'model-b';
    $('service-context').value = '8192';
    $('service-context').dispatchEvent(new Event('input', { bubbles: true }));
  `);
  await check("$('save-key').hidden && !$('save-restart').disabled");
  await evaluate("$('display-language').value = 'zh-CN'; $('display-language').dispatchEvent(new Event('change'))");
  await check(`
    $('dialog-title').textContent === '工作台设置' &&
    $('live-toggle').textContent === '暂停并操作' && $('frame-time').textContent === '自动刷新' &&
    $('service-model').value === 'model-b' && $('save-restart').textContent === '保存并重启服务' &&
    $('dialog').scrollWidth <= $('dialog').clientWidth &&
    $('guide-mode').textContent.includes('技能') && $('record-guide').textContent.includes('从示范学习')
  `);
  await check("$('platforms').lastElementChild.querySelector('button').textContent === '安装 HOScrcpy'");
  assert.equal(hosInstalls, 0);
  await evaluate(`
    $('platforms').lastElementChild.querySelector('button').click();
    $('platforms').lastElementChild.querySelector('button').click();
  `);
  await check(`
    $('platforms').lastElementChild.textContent.includes('已安装 HOScrcpy') &&
    !$('platforms').lastElementChild.querySelector('button') &&
    $('settings-status').textContent.includes('恢复实时')
  `);
  assert.equal(hosInstalls, 1);
  await evaluate("$('save-restart').click()");
  await check(`
    $('settings-status').dataset.tone === 'success' && $('use-images').checked &&
    $('service-images').checked && !$('save-key').hidden && !$('save-key').disabled
  `);
  assert.equal(calls.filter(name => name === 'saveSettings').length, 1);
  await evaluate(`
    $('service-key').value = 'discard-me';
    $('connection-mode').value = 'custom';
    $('connection-mode').dispatchEvent(new Event('change'));
  `);
  await check("$('service-settings').hidden && $('save-restart').hidden && !$('service-key').value");
  await evaluate("$('display-language').value = 'en'; $('display-language').dispatchEvent(new Event('change'))");
  await check("document.documentElement.lang === 'en' && !$('display-language').disabled");
  await evaluate("$('dialog').querySelector('.dialog-close').click()");
  await check("!$('dialog').open");
  await evaluate("$('chat-mode').click()");
  await check("!$('learn-chat').hidden && !$('learn-chat').disabled");
  await evaluate("$('learn-chat').click(); $('guide-begin').click()");
  await check("$('guide-dialog').open && $('guide-markdown').value.includes('unique contact')");
  await evaluate("$('guide-cancel').click()");
  await evaluate("$('chat-mode').click(); $('rename-chat').click()");
  await check("$('chat-rename-dialog').open && $('chat-rename-name').value === 'Fixture'");
  await evaluate(`
    $('chat-rename-name').value = 'Renamed chat';
    $('chat-rename-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  `);
  await check("$('chats').value === 'chat' && $('chats').selectedOptions[0].textContent.startsWith('Renamed chat')");
  assert.deepEqual(renamed, [['phone', 'chat', 'Renamed chat']]);
  await evaluate("$('delete-chat').click()");
  await check("$('chat-delete-dialog').open && $('chat-delete-message').textContent.includes('Renamed chat')");
  await evaluate("$('chat-delete-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))");
  await check("$('chats').value === '' && !$('chats').querySelector('option[value=chat]') && !$('transcript').children.length");
  assert.deepEqual(deleted, [['phone', 'chat']]);

  await evaluate("$('manage-chats').click()");
  await check(`
    $('chat-manage-dialog').open && $('chat-manage-list').querySelector('input[value=active]')?.disabled &&
    !$('chat-manage-more').hidden && !$('chat-manage-more').disabled
  `);
  await evaluate(`
    const search = $('chat-manage-search');
    search.value = 'Alpha';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    $('chat-manage-all').click();
    search.value = 'Beta';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    $('chat-manage-more').click();
  `);
  await check("$('chat-manage-list').querySelector('input[value=beta]') && $('chat-manage-more').hidden");
  await evaluate(`
    $('chat-manage-list').querySelector('input[value=beta]').click();
    $('chat-manage-search').value = '';
    $('chat-manage-search').dispatchEvent(new Event('input', { bubbles: true }));
  `);
  await check(`
    $('chat-manage-list').querySelector('input[value=alpha]').checked &&
    $('chat-manage-list').querySelector('input[value=beta]').checked &&
    !$('chat-manage-list').querySelector('input[value=active]').checked &&
    $('chat-manage-count').textContent.includes('2')
  `);
  await evaluate("$('chat-manage-delete').click()");
  await check("$('chat-delete-dialog').open && $('chat-delete-message').textContent.includes('2')");
  await evaluate("$('chat-delete-cancel').click()");
  await check("!$('chat-delete-dialog').open && $('chat-manage-dialog').open && $('chat-manage-count').textContent.includes('2')");
  assert.deepEqual(deleted, [['phone', 'chat']]);
  await evaluate("$('chat-manage-delete').click(); $('chat-delete-form').requestSubmit()");
  await check(`
    !$('chat-delete-dialog').open && $('chat-manage-dialog').open &&
    !$('chat-manage-list').querySelector('input[value=alpha], input[value=beta]') &&
    $('chat-manage-list').querySelector('input[value=active]')?.disabled &&
    !$('chats').querySelector('option[value=alpha], option[value=beta]') &&
    $('chat-manage-feedback').textContent.includes('2')
  `);
  assert.deepEqual(deleted.slice(1).sort(), [['phone', 'alpha'], ['phone', 'beta']]);
  await evaluate("$('chat-manage-close').click()");
  await check("!$('chat-manage-dialog').open");

  async function beginDemo() {
    await evaluate("$('guide-mode').click()");
    await check("!$('guide-panel').hidden && !$('record-guide').disabled");
    await evaluate("$('record-guide').click()");
    await check("$('guide-dialog').open && $('guide-begin').disabled");
    await evaluate("$('guide-goal').value='Find a contact'; $('guide-goal').dispatchEvent(new Event('input')); $('guide-begin').click()");
    await check("!$('recorder').hidden && $('guide-panel').hidden && !$('rec-pause').disabled && !$('live-screen').hidden");
  }
  await beginDemo();
  await gesture(0, 0.25, 0.75);
  await check("$('rec-steps').textContent.includes('search') && !$('rec-pause').disabled");
  await evaluate("$('rec-pause').click()");
  await gesture(0, 0.5, 0.6);
  await check("$('rec-pause').textContent === 'Resume' && $('rec-steps').children.length === 1 && !$('live-toggle').disabled",
    () => gestures.length === 6);
  await evaluate(`
    $('rec-pause').click();
    $('rec-text').value = 'Pattern';
    $('rec-entry').requestSubmit();
  `);
  await check("$('rec-steps').children.length === 2 && !$('rec-add').disabled");
  await evaluate(`
    $('rec-action').value = 'check';
    $('rec-action').dispatchEvent(new Event('change'));
    $('rec-text').value = 'Pattern';
    $('rec-entry').requestSubmit();
    $('rec-undo').click();
    $('rec-text').value = 'Pattern';
    $('rec-entry').requestSubmit();
    $('rec-finish').click();
  `);
  await check("$('guide-dialog').open && $('guide-markdown').value.includes('unique contact')");
  await evaluate("$('guide-cancel').click()");
  await check("$('recorder').hidden && !$('guide-panel').hidden");
  assert.equal(captures, 3, 'learning a skill must not trigger an extra capture');
  await beginDemo();
  nativeTouch(true, true);
  sendVideo(false);
  await check("$('foreground').textContent === 'H.264' && $('manual-hint').textContent.includes('hold or drag')");
  await evaluate(`
    const ctx = $('live-screen').getContext('2d');
    for (let i = 0; i < 25; i++) {
      ctx.fillStyle = (i * 13 % 19) < 8 ? 'white' : 'black';
      ctx.fillRect(30 + i % 5, 62 + Math.floor(i / 5), 1, 1);
    }
  `);
  for (let i = 0; i < 4; i++) await gesture(0, 0.5, 0.5);
  await check("$('rec-steps').children.length === 4", () => touches.length === 13);
  assert.ok(touches.slice(5).every(item => item.phase === 'up' || item.recordSkill));
  await check("$('rec-steps').textContent.includes('Image patch')", () => calls.includes('identifySkillTap'));
  await check("document.activeElement === $('live-keyboard')");
  shortcut('V', process.platform === 'darwin' ? 'meta' : 'control');
  await check("!$('live-toggle').disabled && $('rec-steps').textContent.includes('粘贴内容')", () => clipboardCommands.length === 3);
  await window.webContents.insertText('录制测试');
  await check("$('live-keyboard').value === ''", () => keyboardCommands.length === 5);
  assert.equal(clipboardCommands.at(-1).action, 'paste');
  assert.equal(clipboardCommands.at(-1).recordSkill, true);
  assert.equal(keyboardCommands.at(-1).text, '录制测试');
  await check("$('rec-steps').children.length === 5 && $('rec-steps').textContent.includes('粘贴内容录制测试')");
  await evaluate("$('rec-finish').click()");
  await check("$('guide-dialog').open && $('guide-markdown').value.includes('unique contact')");
  await evaluate("$('guide-cancel').click()");
  await check("$('recorder').hidden && !$('guide-panel').hidden");
  const starts = () => calls.filter(call => call === 'start').length;
  const beforeLearning = starts();
  await beginDemo();
  await evaluate("$('rec-text').value='Pattern'; $('rec-entry').requestSubmit()");
  await check("$('rec-steps').children.length === 1 && !$('rec-finish').disabled");
  await evaluate("$('rec-finish').click()");
  await check("$('guide-dialog').open && !$('guide-save').disabled && $('guide-markdown').value.includes('unique contact')");
  assert.equal(savedGuide, undefined);
  await evaluate("$('guide-save').click()");
  await check("!$('guide-dialog').open && !!$('guide-list').querySelector('.guide-attach') && !$('guide-list').querySelector('.run-script')");
  await evaluate("$('guide-list').querySelector('summary').click()");
  await check("$('guide-list').textContent.includes('unique contact')");
  await evaluate("$('guide-list').querySelector('.guide-attach').click()");
  await check("!$('guide-chip').hidden && $('guide-chip').textContent.includes('Search contacts')");
  assert.equal(starts(), beforeLearning);
  await evaluate("$('guide-chip').click()");
  await check("$('guide-chip').hidden");
  await evaluate("$('guide-mode').click(); $('guide-list').querySelector('.guide-attach').click()");
  await check("!$('guide-chip').hidden");
  await evaluate("$('prompt').value='Find Lee'; $('prompt').dispatchEvent(new Event('input')); $('start').click()");
  await check("$('guide-chip').hidden", () => !!guidedChat);
  assert.deepEqual(guidedChat.guideRef, { id: guide.id, version: 1 });
  assert.equal(guidedChat.message, 'Find Lee');
  assert.equal(starts(), beforeLearning + 1);
  console.log('Guide recording, draft review, save and chat attachment OK');
  targets.close();
  assert.deepEqual(errors, []);
  assert.equal(window.isVisible(), false);
}

smoke().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
