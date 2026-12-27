import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { translatePage, t, counted, describe, nice } from '../../desktop/renderer/i18n/index.mjs';
import { turnAnswer, turnStatusText } from '../../desktop/renderer/chat/timeline.mjs';
import { createServiceEditor } from '../../desktop/renderer/settings/service.mjs';

test('The workbench translates its markup, accessible labels and messages when the language changes', async () => {
  const html = await readFile(new URL('../../desktop/index.html', import.meta.url), 'utf8');
  const sourceAttributes = [...html.matchAll(/\b(data-i18n(?:-[\w-]+)?)="([^"]+)"/g)];
  const nodes = sourceAttributes.map(([, attribute, key]) => ({
    attributes: new Map([[attribute, key]]),
    textContent: '',
    getAttribute(name) { return this.attributes.get(name); },
    setAttribute(name, value) { this.attributes.set(name, value); },
  }));
  const draft = { textContent: '原始内容 / Original content' };
  const document = {
    documentElement: {},
    querySelectorAll(selector) {
      const attribute = selector.slice(1, -1);
      return [...nodes, draft].filter(node => node.attributes?.has(attribute));
    },
  };
  const deviceName = '设备 / Fixture {device}';

  for (const [language, scan, prompt, target, steps, error] of [
    ['en', 'Rescan devices', 'Search names, descriptions or keywords', 'Demonstrate on', ['1 step', '2 steps'], /paused/],
    ['zh-CN', '重新扫描设备', '搜索技能名称、用途或关键词', '在', ['1 步', '2 步'], /已暂停/],
  ]) {
    translatePage(language, document);
    assert.equal(document.documentElement.lang, language);
    sourceAttributes.forEach(([, attribute, key], index) => {
      const node = nodes[index];
      const translation = attribute === 'data-i18n' ? node.textContent : node.getAttribute(attribute.slice(10));
      assert.ok(translation && translation !== key, `${language}: ${attribute}="${key}"`);
    });
    assert.equal(nodes.find(node => node.getAttribute('data-i18n-aria-label') === 'rescan').getAttribute('aria-label'), scan);
    assert.equal(nodes.find(node => node.getAttribute('data-i18n-placeholder') === 'guideSearch').getAttribute('placeholder'), prompt);
    assert.ok(t('guideDemo', { device: deviceName }).startsWith(target) && t('guideDemo', { device: deviceName }).includes(deviceName));
    assert.deepEqual([counted('stepCount', 1), counted('stepCount', 2)], steps);
    assert.match(describe('NO_PROGRESS'), error);
    assert.match(describe('NO_PROGRESS'), /\(NO_PROGRESS\)$/);
    for (const code of ['GUIDE_NOT_FOUND', 'GUIDE_UNAVAILABLE', 'GUIDE_PLATFORM_MISMATCH', 'GUIDE_VERSION_MISMATCH'])
      assert.match(describe(code), language === 'en' ? /skill/i : /技能/);
    for (const code of ['APPIUM_UNREACHABLE', 'DEVICE_SESSION_CLOSE_FAILED'])
      assert.match(describe(code), language === 'en' ? /Connection diagnostics/ : /连接诊断/);
    assert.match(describe('APPIUM_SESSION_UNAVAILABLE'), language === 'en' ? /session ended/ : /会话已结束/);
    assert.match(describe('DEVICE_OFFLINE'), language === 'en' ? /offline/ : /已离线/);
    assert.match(describe('DEVICE_UNAVAILABLE'), language === 'en' ? /Rescan devices/ : /重新扫描设备/);
    for (const code of ['GUIDE_TOO_LARGE', 'GUIDE_INVALID_RESPONSE', 'MODEL_NETWORK_ERROR', 'MODEL_HTTP_429', 'CONTEXT_BUDGET'])
      assert.match(describe(code), language === 'en' ? /[a-z]/ : /\p{Script=Han}/u);
    assert.equal(draft.textContent, '原始内容 / Original content');
  }
});

test('screenshot settings name both recipients for the selected profile in either language', () => {
  const fields = new Map();
  const $ = id => {
    if (!fields.has(id)) fields.set(id, { value: '', checked: false, dataset: {} });
    return fields.get(id);
  };
  $('connection-mode').value = 'custom';
  $('endpoint').value = 'https://service.invalid';
  const model = { mode: 'custom', endpoint: $('endpoint').value, modelProfiles: [
    { id: 'main', allowsImages: true, locatorProfile: 'phone-icons' },
    { id: 'phone-icons', allowsImages: true },
    { id: 'text-only', allowsImages: false },
  ] };
  createServiceEditor({ $, model });
  const hint = $('images-hint');
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const select = value => {
      $('model-id').value = value;
      $('model-id').onchange();
    };
    $('use-images').checked = false;
    select('');
    assert.match(hint.textContent, language === 'zh-CN' ? /手机截图.*main.*定位模型.*phone-icons/ : /screenshots.*main.*locator.*phone-icons/);
    select('phone-icons');
    assert.equal(hint.textContent, t('imagesAllowed'));
    select('text-only');
    assert.equal(hint.textContent, t('imagesDenied'));
    $('use-images').checked = true;
    $('use-images').onchange();
    assert.equal(hint.textContent, t('chooseImageProfile'));
    assert.equal(hint.dataset.tone, 'warning');
    select('main');
    assert.equal(hint.textContent, t('imagesWithLocator', { model: 'main', locator: 'phone-icons' }));
    assert.equal(hint.dataset.tone, '');
  }
});

test('An inconclusive screen check suggests retrying without claiming a password prompt or a dialog', () => {
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const message = describe('SENSITIVE_OR_BLOCKED_SCREEN');
    assert.match(message, language === 'en' ? /safe.*try again/i : /安全操作.*重试/);
    assert.doesNotMatch(message, /password|dialog|密码|弹窗/i);
    assert.match(describe('DEVICE_AUTH_REQUIRED'), language === 'en' ? /verification/i : /验证/);
    assert.match(describe('DEVICE_LOCKED'), language === 'en' ? /unlock/i : /解锁/);
  }
});

test('phone operations and their stop reasons have localized chat messages', () => {
  const actions = [
    'findInList', 'scrollToEdge', 'openListItem', 'swipeRow', 'expandSection', 'collapseSection',
    'setChecked', 'selectMultiple', 'openPicker', 'chooseOption', 'pickOption', 'setSlider', 'fillField',
    'dismissPopup', 'skipAd', 'waitForText', 'switchByName', 'handoffText', 'recentApps',
  ];
  const reasons = [
    'LIST_LAYOUT_UNAVAILABLE', 'LIST_CONTEXT_CHANGED', 'LIST_NO_PROGRESS', 'LIST_ITEM_NOT_FOUND', 'LIST_SCROLL_LIMIT',
    'HANDOFF_SAME_APP', 'HANDOFF_TARGET_NOT_EMPTY', 'HANDOFF_FIELD_UNAVAILABLE', 'INVALID_INPUT_TEXT',
    'APP_NAME_UNRESOLVED', 'AMBIGUOUS_APP_NAME', 'APP_ID_NOT_LISTED', 'ORDINARY_EDITABLE_FIELD_REQUIRED', 'CHECKBOX_UNAVAILABLE',
    'POPUP_TARGET_UNAVAILABLE', 'POPUP_DISMISS_UNVERIFIED', 'SECTION_STATE_UNVERIFIED', 'WAIT_TIMEOUT',
    'FORM_CONTROL_UNSUPPORTED', 'FORM_RESULT_UNVERIFIED',
  ];
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const pattern = language === 'en' ? /[a-z]/ : /\p{Script=Han}/u;
    for (const name of [...actions, ...reasons]) {
      assert.notEqual(nice(name), name);
      assert.match(nice(name), pattern);
    }
    for (const reason of reasons) {
      assert.match(describe(reason), pattern);
      assert.ok(describe(reason).endsWith('(' + reason + ')'));
    }
  }
});

test('Turn labels distinguish an unverified result from a missing action in both languages', () => {
  const review = { status: 'failed', replyRequested: false, reason: 'INPUT_NOT_VERIFIED' };
  for (const language of ['en', 'zh-CN']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const zh = language === 'zh-CN';
    for (const reason of [
      'INPUT_NOT_VERIFIED', 'INPUT_ALREADY_ATTEMPTED', 'SEARCH_RESULTS_UNVERIFIED',
      'APP_NOT_FOREGROUND', 'BLUETOOTH_STATE_UNVERIFIED', 'SWITCH_STATE_UNVERIFIED',
      'SECTION_STATE_UNVERIFIED', 'POPUP_DISMISS_UNVERIFIED', 'FORM_RESULT_UNVERIFIED',
      'SWIPE_RESULT_UNCONFIRMED', 'VIDEO_PAUSE_UNCONFIRMED', 'COMMENT_CLOSE_UNCONFIRMED',
      'KEYBOARD_DISMISS_UNVERIFIED', 'ACTION_OUTCOME_UNKNOWN',
    ]) assert.equal(turnStatusText({ ...review, reason }), zh ? '结果待核实' : 'Result unconfirmed', reason);
    for (const reason of [
      'INPUT_FOCUS_UNCONFIRMED', 'INPUT_TARGET_CHANGED', 'SEARCH_NOT_SUBMITTED', 'SWIPE_NOT_DISPATCHED',
      'COMMENT_PANEL_STILL_OPEN', 'TASK_INCOMPLETE', 'NO_PROGRESS', undefined,
    ]) assert.equal(turnStatusText({ ...review, reason }), zh ? '本轮未完成' : 'Turn incomplete', reason);
    const question = { ...review, replyRequested: true };
    assert.equal(turnStatusText(question), turnStatusText(review));
    assert.equal(turnStatusText({ ...review, replyRequested: undefined }), turnStatusText(review));
    assert.equal(turnStatusText({ ...review, status: 'unknown' }), zh ? '结果未知' : 'Outcome unknown');
    assert.equal(turnStatusText({ ...review, status: 'succeeded' }), zh ? '已完成' : 'Completed');
  }
});

test('collection and budget pauses keep their reason even for older turns marked as questions', () => {
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    for (const [reason, zh, en] of [
      ['FINDINGS_INCOMPLETE', '采集未完成', 'Collection incomplete'],
      ['STALE_OBSERVATION', '画面已变化', 'Screen changed'],
      ['DEVICE_LOCKED', '设备已锁屏', 'Device locked'],
      ['TIME_BUDGET', '本轮时间已用完', 'Time limit reached'],
      ['DECISION_BUDGET', '本轮已达决策上限', 'Decision limit reached'],
      ['MODEL_REPLY_TRUNCATED', '模型回复已截断', 'Model reply truncated'],
      ['RUN_TIMEOUT', '本轮时间已用完', 'Time limit reached'],
    ]) {
      const status = 'failed';
      for (const replyRequested of [true, false, undefined]) {
        const turn = { status, reason, replyRequested };
        assert.equal(turnStatusText(turn), language === 'zh-CN' ? zh : en);
        assert.equal(turnStatusText(turn, true), turnStatusText(turn));
      }
    }
    for (const reason of ['DEVICE_AUTH_REQUIRED', 'SENSITIVE_OR_BLOCKED_SCREEN', 'TASK_INCOMPLETE', undefined]) {
      const turn = { status: 'failed', reason, replyRequested: true };
      assert.equal(turnStatusText(turn), t('turnIncomplete'));
    }
  }
});

test('old stock lock prompts explain conditional preparation without replacing saved findings', () => {
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const old = language === 'zh-CN' ? '手机已锁屏。请在手机上解锁，然后回复「继续」。'
      : 'The phone is locked. Please unlock it and reply to continue.';
    const turn = { assistant: old, status: 'failed', reason: 'DEVICE_LOCKED', replyRequested: true };
    assert.equal(turnAnswer(turn), t('lockPauseHelp'));
    assert.equal(turnAnswer({ ...turn, reason: 'DEVICE_AUTH_REQUIRED' }), old);
    const partial = 'Item 1\n' + old;
    assert.equal(turnAnswer({ ...turn, assistant: partial }), partial);
  }
});

test('a stale video prompt in history offers a fresh check while preserving custom replies', () => {
  for (const language of ['zh-CN', 'en']) {
    translatePage(language, { documentElement: {}, querySelectorAll: () => [] });
    const old = language === 'zh-CN' ? '多次读取后仍未取得稳定的手机画面。请确认手机已解锁并停在目标应用后回复。'
      : 'The phone screen remained unstable after several attempts. Please unlock the phone, open the target app, and reply.';
    const turn = { assistant: old, status: 'failed', reason: 'STALE_OBSERVATION', replyRequested: true };
    assert.equal(turnAnswer(turn), t('screenChangedHelp'));
    const partial = 'Item 1\n' + old;
    assert.equal(turnAnswer({ ...turn, assistant: partial }), partial);
  }
});
