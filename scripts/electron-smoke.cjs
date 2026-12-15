const assert = require('node:assert/strict');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { app } = require('electron');

app.disableHardwareAcceleration();
app.dock?.hide();
const desktop = process.argv.at(-1);
const { createWorkbenchWindow, entry } = require(join(desktop, 'main', 'window.cjs'));

async function smoke() {
  await app.whenReady();
  const calls = [];
  const errors = [];
  let scans = 0, captures = 0;
  const frame = () => ({
    image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    observedAt: new Date().toISOString(), controls: [], observationId: 'token',
  });
  // Exercise the production window, IPC handlers, preload and renderer without
  // discovering the user's daemon, devices, saved settings or shortcuts.
  const replies = {
    config: () => ({
      mode: 'local', language: 'en', local: true, connectionStatus: 'online', serviceWarning: 'SERVICE_BUILD_MISMATCH',
    }),
    setLanguage: language => ({ language }),
    assertLocalHost() {},
    devices: () => ({
      devices: scans++ ? [{ id: 'phone', model: 'Fixture', available: true, platform: 'harmony' }] : [],
      unavailable: [],
    }),
    history: () => ({ history: [
      { id: 'script', mode: 'script', title: 'Example', status: 'succeeded', summaryOnly: true },
    ] }),
    refresh() {
      captures++;
      return { frame: {
        ...frame(), blockedReason: 'DEVICE_LOCKED',
        ...(captures > 1 && { screenState: { power: 'asleep', lock: 'swipe' } }),
      } };
    },
    action(...args) {
      assert.equal(args[0], 'phone');
      assert.deepEqual(args[1], { action: 'ensureDeviceReady' });
      assert.ok(args.slice(2).every(arg => arg === undefined));
      return { result: { action: 'ensureDeviceReady', status: 'succeeded' }, frame: frame() };
    },
    library: () => [{ id: 'chat', title: 'Fixture', stepCount: 0 }],
    conversation(...args) {
      const turn = args[2] ? 1 : 2;
      return {
        id: 'chat', revision: '1', nextCursor: turn === 2 ? 'older' : undefined, turns: [
          { turn, runId: 'chat-' + turn, user: 'Read screen', assistant: 'Paused', status: 'needs_review',
            reason: turn === 2 ? 'INPUT_NOT_VERIFIED' : 'SWIPE_NOT_DISPATCHED', replyRequested: false },
        ],
      };
    },
    scripts(...args) {
      assert.deepEqual(args, [false, true]);
      const skill = { source: 'skill', id: 'connect.wifi', title: 'Network settings' };
      return [
        { source: 'user', id: 'saved', title: 'Open chat', stepCount: 1, platforms: ['harmony'] },
        { ...skill, version: 1, platforms: ['ios'] }, { ...skill, version: 2, platforms: ['harmony'] },
        { ...skill, id: 'omu.open-settings', version: 1, title: 'Open Settings', platforms: ['harmony'] },
        { ...skill, id: 'omu.bluetooth', version: 1, title: 'Check Bluetooth page and return to Settings', platforms: ['harmony'] },
        { ...skill, id: 'demo.search', version: 1, title: 'Search', platforms: ['harmony'],
          parameters: { query: { type: 'string', maxLength: 12 } } },
      ];
    },
    start(...args) {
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
  const window = createWorkbenchWindow({
    workbench,
    configureHost: () => ({ android: true, harmony: true, androidSetup: { supported: true } }),
    updateMenu() {},
    errorCode(error) { errors.push(error); return 'UNEXPECTED_SMOKE_REQUEST'; },
  });
  window.webContents.setBackgroundThrottling(false);
  await window.loadFile(entry);
  const evaluate = code => window.webContents.executeJavaScript(
    `(() => { const $ = id => document.getElementById(id); ${code} })()`,
  );
  const check = async code => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (errors.length) throw errors[0];
      if (await evaluate(`return (${code});`)) return;
      await sleep(50);
    }
    throw Error('Workbench renderer failed check ' + code + ' IPC calls ' + JSON.stringify(calls));
  };
  await check(`
      typeof window.omu?.devices === 'function' &&
      typeof window.require === 'undefined' &&
      typeof window.changeLanguage === 'undefined' &&
      document.getElementById('scan-status').textContent.includes('No devices found') &&
      getComputedStyle(document.querySelector('.shell')).display === 'grid' &&
      !document.getElementById('scan').disabled
  `);
  assert.deepEqual(calls, ['config', 'devices']);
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
    $('script-list').children.length === 6 &&
    $('script-list').querySelectorAll('[data-skill-id] button').length === 5 &&
    $('script-list').querySelector('[data-skill-version="1"] .run-script').disabled &&
    !$('script-list').querySelector('[data-skill-version="2"] .run-script').disabled &&
    $('script-list').querySelectorAll('[data-id="saved"] button').length === 2
  `);
  await evaluate("$('model-settings').click()");
  await check("$('dialog').open && !$('model-content').hidden && $('platforms').children.length === 2");
  await evaluate("$('display-language').value = 'zh-CN'; $('display-language').dispatchEvent(new Event('change'))");
  await check(`
    $('dialog-title').textContent === '工作台设置' &&
    $('script-list').querySelector('[data-skill-id="omu.open-settings"] h3').textContent === '打开设置' &&
    $('script-list').querySelector('[data-skill-id="omu.bluetooth"] h3').textContent === '查看蓝牙页面并返回设置'
  `);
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
  assert.deepEqual(errors, []);
  assert.equal(window.isVisible(), false);
}

smoke().then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
