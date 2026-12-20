const assert = require('node:assert/strict');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { app, nativeImage } = require('electron');

app.disableHardwareAcceleration();
app.dock?.hide();
const desktop = process.argv.at(-1);
const { createWorkbenchWindow, entry } = require(join(desktop, 'main', 'window.cjs'));

async function smoke() {
  await app.whenReady();
  const calls = [];
  const errors = [];
  const acknowledged = [];
  const gestures = [];
  const touches = [];
  const renamed = [];
  const deleted = [];
  const firstTap = Promise.withResolvers();
  const firstDown = Promise.withResolvers();
  const size = { width: 320, height: 640 };
  let liveId;
  let scans = 0, captures = 0;
  let awake = false, override = 'inherit';
  let service = {
    endpoint: 'https://example.com/v1', model: 'model-a', hasKey: true, allowImages: false,
    modelFromEnv: false, imagesFromEnv: false, contextFromEnv: false, profilesFromEnv: false,
  };
  const modelProfiles = () => [{ id: 'default', allowsImages: service.allowImages }];
  const frame = () => ({
    image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    observedAt: new Date().toISOString(), controls: [], observationId: 'token',
  });
  function sendPicture(shade, format = 'png') {
    const pixels = Buffer.alloc(size.width * size.height * 4, Buffer.from([shade, shade, shade, 255]));
    const picture = nativeImage.createFromBitmap(pixels, size);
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
    devices: () => ({
      devices: scans++ ? [{ id: 'phone', model: 'Fixture', available: true, platform: 'harmony' }] : [],
      supportsAntiIdle: scans > 1,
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
    history: () => ({ history: [
      { id: 'script', mode: 'script', title: 'Example', status: 'succeeded', summaryOnly: true, started: '2025-01-01T00:00:00Z' },
    ] }),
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
    refresh() {
      captures++;
      return { frame: {
        ...frame(), blockedReason: 'DEVICE_LOCKED',
        ...(captures > 2 && { screenState: { power: 'asleep', lock: 'swipe' } }),
      } };
    },
    action(...args) {
      assert.equal(args[0], 'phone');
      if (args[5] === true) {
        assert.deepEqual(args.slice(1, 5), [{ action: 'input', text: 'Pattern', replace: true }, undefined, undefined, undefined]);
        return { result: { status: 'succeeded', skillStep: { ...args[1], id: 'query', inApp: 'demo.app' } } };
      }
      assert.deepEqual(args[1], { action: 'ensureDeviceReady' });
      assert.ok(args.slice(2).every(arg => arg === undefined));
      return { result: { action: 'ensureDeviceReady', status: 'succeeded' }, frame: frame() };
    },
    library: () => ({ items: [{ id: 'chat', title: 'Fixture', stepCount: 2 }], nextCursor: undefined }),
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
          { turn, runId: 'chat-' + turn, user: 'Read screen', assistant: 'Paused', status: 'needs_review',
            reason: turn === 2 ? 'INPUT_NOT_VERIFIED' : 'SWIPE_NOT_DISPATCHED', replyRequested: false },
        ],
      };
    },
    draftSkill(source) {
      assert.deepEqual(source, { conversationId: 'chat', title: 'Fixture' });
      return { schemaVersion: 1, id: 'mobile-test', title: 'Search', version: 1, platforms: ['harmony'],
        steps: [{ action: 'input', text: 'private example' }, { action: 'goHome' }] };
    },
    validateSkill(skill) {
      assert.deepEqual(skill.parameters, { term: { type: 'string', maxLength: 200 } });
      assert.deepEqual(skill.steps, [{ action: 'input', text: { param: 'term' } }]);
      assert.ok(!JSON.stringify(skill).includes('private example'));
    },
    skills() {
      const skill = { id: 'connect.wifi', title: 'Network settings' };
      return [
        { ...skill, version: 1, platforms: ['ios'] }, { ...skill, version: 2, platforms: ['harmony'] },
        { ...skill, id: 'omu.open-settings', version: 1, title: 'Open Settings', platforms: ['harmony'] },
        { ...skill, id: 'omu.bluetooth', version: 1, title: 'Check Bluetooth page and return to Settings', platforms: ['harmony'] },
        { ...skill, id: 'demo.search', version: 1, title: 'Search', platforms: ['harmony'],
          parameters: { query: { type: 'string', maxLength: 12 } } },
      ];
    },
    start(...args) {
      if (args[2].skill) {
        assert.deepEqual(args[2].skill.steps, [{ action: 'check', label: { param: 'query' } }]);
        assert.deepEqual(args[2].skillArgs, { query: 'New value' });
        window.webContents.send('omu:event', { type: 'run', device: 'phone',
          record: { id: 'debug', mode: 'script', status: 'failed', title: 'Test',
            started: new Date().toISOString(), events: [], reason: 'WAIT_TIMEOUT', result: { failedStep: 1 } } });
        return 'debug';
      }
      assert.deepEqual(args, ['phone', 'script', args[2].skillId === 'demo.search' ? {
        skillId: 'demo.search', skillVersion: 1, title: 'Search', skillArgs: { query: '猫咪' },
      } : {
        skillId: 'connect.wifi', skillVersion: 2, title: 'Network settings',
      }]);
      return 'started';
    },
    runDetails: (_id, run) => ({ events: [{ name: 'Verify ' + run, status: 'observed' }] }),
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
  const firstLiveId = liveId;
  await check("!$('anti-idle').hidden && $('awake-mode').value === 'inherit' && !$('awake-global').checked");
  await evaluate("$('awake-global').click()");
  await check("$('awake-global').checked && $('awake-status').dataset.state === 'active'");
  await evaluate("$('awake-mode').value = 'off'; $('awake-mode').dispatchEvent(new Event('change'))");
  await check("$('awake-global').checked && $('awake-mode').value === 'off' && $('awake-status').dataset.state === 'off'");
  await evaluate("$('awake-global').click()");
  await check("!$('awake-global').checked && !$('awake-global').disabled && $('awake-mode').value === 'off'");
  sendPicture(225, 'jpeg');
  await checkPicture(225, 2);
  await check("$('foreground').textContent === 'MJPEG' && $('frame-time').textContent === 'Live'");
  assert.deepEqual(acknowledged, [firstLiveId, firstLiveId]);
  assert.equal(captures, 1);
  await evaluate("$('live-toggle').click()");
  await check("$('live-screen').hidden && !$('screen').hidden && !$('refresh').hidden && !$('live-toggle').disabled && $('control').getClientRects().length");
  assert.equal(liveId, undefined);
  assert.equal(captures, 2);
  await check("$('manual-hint').textContent.includes('DEVICE_LOCKED') && $('back').disabled && !$('refresh').disabled");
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
  assert.equal(calls.filter(name => name === 'action').length, 1);
  await evaluate("$('live-toggle').click()");
  await checkPicture(40, 3);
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
  const nativeTouch = enabled => window.webContents.send('omu:live-preview', {
    type: 'livePreview', device: 'phone', streamId: liveId, nativeTouch: enabled,
  });
  const pointer = (type, x, y) => evaluate(`
    const canvas = $('live-screen'), rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('${type}', {
      bubbles: true, cancelable: true, pointerId: 2, pointerType: 'mouse', isPrimary: true,
      button: ${type === 'pointermove' ? -1 : 0}, buttons: ${type === 'pointerup' ? 0 : 1},
      clientX: rect.left + ${x} * rect.width, clientY: rect.top + ${y} * rect.height,
    }));
  `);
  nativeTouch(true);
  sendVideo(false);
  await checkPicture(120, 5);
  await check("$('foreground').textContent === 'H.264' && $('manual-hint').textContent.includes('hold or drag')");
  // Each phase must reach the main process before release, even when the
  // down response is still pending. The picture can change under the drag.
  await pointer('pointerdown', 0.2, 0.85);
  await check('true', () => touches.length === 1);
  await pointer('pointermove', 0.4, 0.6);
  await check('true', () => touches.length === 2);
  assert.deepEqual(touches.map(item => item.phase), ['down', 'move']);
  sendVideo(true);
  await checkPicture(190, 6);
  firstDown.resolve();
  await pointer('pointerup', 0.75, 0.2);
  await check('true', () => touches.length === 3);
  assert.deepEqual(touches.map(item => item.phase), ['down', 'move', 'up']);
  assert.deepEqual(touches.map(item => item.frame), [3, 3, 4]);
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
  await check("!$('older-turns').hidden && !!$('transcript').querySelector('[data-status=needs_review]')");
  assert.ok(!calls.includes('runDetails'));
  await evaluate("$('transcript').querySelector('summary').click()");
  await check("$('transcript').textContent.includes('Verify chat-2')");
  await evaluate("$('older-turns').click()");
  await check("$('transcript').children.length === 2 && $('older-turns').hidden && !!$('transcript').querySelector('details[open]')");
  await check("$('transcript').textContent.includes('Result unconfirmed') && $('transcript').textContent.includes('Turn incomplete')");
  await evaluate("$('script-mode').click(); $('journal-toggle').click()");
  await check("$('events').textContent.includes('Verify script')");
  assert.equal(calls.filter(name => name === 'runDetails').length, 2);
  await check(`
    $('skills-mine').getAttribute('aria-pressed') === 'true' &&
    document.querySelectorAll('.skill-filters button').length === 2 &&
    !('scripts' in window.omu) &&
    !$('script-list').querySelector('.script-row') &&
    $('script-list').textContent.includes('Create a skill') &&
    !$('import-skill').disabled && !$('new-skill').disabled
  `);
  assert.ok(!calls.includes('skills'));
  await evaluate("$('skills-installed').click()");
  await check(`
    $('script-list').children.length === 5 &&
    $('script-list').querySelectorAll('[data-skill-id] button').length === 5 &&
    $('script-list').querySelector('[data-skill-version="1"] .run-script').disabled &&
    !$('script-list').querySelector('[data-skill-version="2"] .run-script').disabled &&
    !$('script-list').querySelector('[data-id="saved"]')
  `);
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
    $('script-list').querySelector('[data-skill-id="omu.open-settings"] h3').textContent === '打开设置' &&
    $('script-list').querySelector('[data-skill-id="omu.bluetooth"] h3').textContent === '查看蓝牙页面并返回设置'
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
  await evaluate("$('script-search').value = 'CONNECT.wifi v2'; $('script-search').dispatchEvent(new Event('input'))");
  await check("$('script-list').children.length === 1 && $('script-list').textContent.includes('connect.wifi v2')");
  await evaluate("$('script-list').querySelector('.run-script').click()");
  await check("!$('script-list').querySelector('.run-script').disabled");
  assert.equal(calls.filter(name => name === 'start').length, 1);
  await evaluate(`
    $('script-search').value = 'demo.search';
    $('script-search').dispatchEvent(new Event('input'));
    $('script-list').querySelector('.run-script').click();
  `);
  await check(`
    $('skill-dialog').open && $('skill-target').textContent.includes('Fixture') &&
    $('skill-fields').textContent.includes('Search query') &&
    $('skill-fields').querySelector('input') === document.activeElement &&
    !$('skill-form').checkValidity() && $('skill-dialog').scrollWidth <= $('skill-dialog').clientWidth
  `);
  assert.equal(calls.filter(name => name === 'start').length, 1);
  await evaluate(`
    const query = $('skill-fields').querySelector('input');
    query.value = '猫咪';
    query.dispatchEvent(new Event('input'));
    $('skill-form').requestSubmit();
  `);
  await check("!$('skill-dialog').open && !$('skill-fields').children.length && !$('script-list').querySelector('.run-script').disabled");
  assert.equal(calls.filter(name => name === 'start').length, 2);
  await evaluate("$('chat-mode').click()");
  await check("!$('open-recording').hidden && !$('open-recording').disabled");
  await evaluate("$('open-recording').click()");
  await check("$('skill-studio').open && $('studio-steps').children.length === 2");
  await evaluate(`
    $('studio-steps').lastElementChild.querySelector('.studio-step-head button:last-child').click();
    const mode = $('studio-steps').querySelector('select');
    mode.value = 'param';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
    const param = $('studio-steps').querySelector('input');
    param.value = 'term';
    param.dispatchEvent(new Event('input', { bubbles: true }));
    $('studio-api').open = true;
  `);
  await check(`$('studio-payload').textContent.includes('"skillArgs"') &&
    !$('studio-payload').textContent.includes('private example') &&
    $('skill-studio').scrollWidth <= $('skill-studio').clientWidth`);
  await evaluate("$('studio-keep').click()");
  await check("!$('skill-studio').open && !!$('script-list').querySelector('[data-skill-id=mobile-test]')");
  await evaluate("$('new-skill').click(); $('studio-add').click()");
  await check("$('studio-steps').children.length === 1 && $('studio-steps').querySelector('input')");
  await evaluate("$('studio-cancel').click()");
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
  await evaluate("$('script-mode').click(); $('record-skill').click()");
  await check("!$('recorder').hidden && $('script-panel').hidden && !$('rec-pause').disabled && !$('live-screen').hidden");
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
  await check("$('skill-studio').open && $('studio-steps').children.length === 3 && $('studio-suggestions').children.length === 1");
  await evaluate("$('studio-suggestions').firstChild.click(); $('studio-api').open = true");
  await check(`$('studio-payload').textContent.includes('"query"') && !$('studio-payload').textContent.includes('Pattern')`);
  await evaluate("$('studio-steps').lastElementChild.querySelector('[aria-label=\"Single step\"]').click()");
  await check("$('skill-dialog').open");
  await evaluate(`
    const query = $('skill-fields').querySelector('input');
    query.value = 'New value';
    query.dispatchEvent(new Event('input'));
    $('skill-form').requestSubmit();
  `);
  await check("$('studio-feedback').textContent.includes('Step 3 failed') && $('studio-steps').lastElementChild.dataset.debug === 'failed'");
  await evaluate("$('studio-cancel').click()");
  await check("!$('skill-studio').open && !$('recorder').hidden && $('rec-steps').children.length === 3");
  await sleep(250);
  assert.equal(captures, 3, 'live skill debugging must not trigger an extra capture');
  await evaluate("$('rec-cancel').click()");
  await check("$('recorder').hidden && !$('script-panel').hidden");
  assert.deepEqual(errors, []);
  assert.equal(window.isVisible(), false);
}

smoke().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
