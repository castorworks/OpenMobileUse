import { maxDemonstrationSteps } from '../automation/recording/step.js';
import { isPhonePlatform } from './document.js';
import { sensitiveText } from '../execution/field-safety.js';
import { isAppIdentifier } from '../execution/selectors.js';
import { isStepKind } from '../execution/steps.js';
import { object } from '../shared/validation.js';
import { ApiError } from '../storage/api-data.js';

function invalid(): never {
  throw new ApiError(422, 'INVALID_GUIDE_INPUT');
}

// An arbitrary label may be a contact, an OTP, a message or an instruction
// from another app. Keep only familiar UI vocabulary, never the full screen.
const commonLabels = new Set([
  '搜索', '搜索框', '查找', '输入框', '取消', '确定', '确认', '返回', '下一步', '完成', '关闭', '保存', '更多',
  '首页', '设置', '蓝牙', '网络', '通知', '通用', '隐私', '应用', '权限', '允许', '拒绝', '登录', '退出登录',
  '微信', '通讯录', '发现', '我', '联系人', '聊天', '消息', '发送', '添加', '删除', '编辑', '分享', '扫一扫',
  'search', 'search field', 'find', 'cancel', 'ok', 'confirm', 'back', 'next', 'done', 'close', 'save', 'more',
  'home', 'settings', 'bluetooth', 'network', 'wi-fi', 'notifications', 'general', 'privacy', 'apps', 'permissions',
  'allow', 'deny', 'sign in', 'sign out', 'wechat', 'contacts', 'discover', 'me', 'chats', 'messages', 'send',
  'add', 'delete', 'edit', 'share', 'scan',
]);

function landmark(value: unknown) {
  if (typeof value !== 'string' || value.length > 32) return;
  const name = value.trim().toLowerCase();
  if (commonLabels.has(name)) return name;
}

// Preserve the kind of control even if its label had to be removed. Never
// forward arbitrary accessibility class names or resource IDs to the model.
function controlRole(value: unknown) {
  if (typeof value !== 'string') return;
  const role = value.split('.').at(-1)?.replace(/^XCUIElementType/, '');
  if (role && /^(?:TextField|EditText|SearchField|TextView|Button|ImageButton|ImageView|Switch|CheckBox|Cell|Link|Tab|Slider|Picker|ListItem|RadioButton)$/i.test(role))
    return role;
}

function direction(step: Record<string, unknown>) {
  const { direction, fromX, fromY, toX, toY } = step;
  if (typeof direction === 'string' && ['up', 'down', 'left', 'right'].includes(direction)) return direction;
  if (typeof fromX !== 'number' || typeof fromY !== 'number' || typeof toX !== 'number' || typeof toY !== 'number') return;
  const dx = toX - fromX, dy = toY - fromY;
  if (dx || dy) return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
}

// Additional observations emitted by manual and conversational demonstrations.
const observedActions = new Set([
  'launchApp', 'focusEditor', 'inputFocused', 'check', 'pause', 'tapScreenText', 'checkScreenText',
  'tapImage', 'checkImage', 'pauseVideoCenter', 'verifiedSearch', 'findInList', 'openListItem',
  'swipeRow', 'expandSection', 'collapseSection', 'setChecked', 'selectMultiple', 'openPicker',
  'chooseOption', 'pickOption', 'setSlider', 'fillField', 'waitForText', 'switchByName', 'handoffText',
  'scrollToEdge', 'dismissPopup', 'skipAd',
]);

function summarize(item: unknown, position: number) {
  if (!object(item)) invalid();
  const { action, reading, screen } = item;
  if (typeof action !== 'string' || !(isStepKind(action) || observedActions.has(action))) invalid();
  const app = item.app ?? item.inApp;
  const anchors = object(screen) && Array.isArray(screen.anchors)
    ? screen.anchors.slice(0, 3).map(anchor => object(anchor) && landmark(anchor.label)).filter(Boolean) : [];
  const target = landmark(item.label) ?? (object(reading) ? landmark(reading.label) : undefined) ??
    (action === 'tapScreenText' || action === 'checkScreenText' ? landmark(item.text) : undefined);
  return {
    index: position + 1, action,
    app: typeof app === 'string' && app.length <= 100 && isAppIdentifier(app) && (app === 'settings' || app.includes('.')) &&
      !sensitiveText.test(app) && !/\d{6}/.test(app) ? app : undefined,
    target, role: controlRole(item.role), landmarks: anchors.length ? anchors : undefined,
    direction: direction(item),
    checkedBefore: object(reading) && typeof reading.checked === 'boolean' ? reading.checked : undefined,
    checked: typeof item.checked === 'boolean' ? item.checked : undefined,
    state: item.state === 'hidden' || item.state === 'visible' ? item.state : undefined,
  };
}

export function guideEvidence(goal: string, recording: unknown) {
  if (typeof goal !== 'string' || goal.length > 500 || !goal.trim() || /[\p{Cs}]/u.test(goal)) invalid();
  if (!object(recording) || !isPhonePlatform(recording.platform) || !Array.isArray(recording.steps) ||
      !recording.steps.length || recording.steps.length > maxDemonstrationSteps ||
      Object.keys(recording).some(key => key !== 'platform' && key !== 'steps')) invalid();
  const { platform, steps } = recording;
  // A chat title used as the goal may echo a value entered during the demo.
  for (const step of steps) {
    if (!object(step)) invalid();
    const input = step.action === 'input' || step.action === 'inputFocused' || step.action === 'fillField';
    for (const value of [input && step.text, step.query, object(step.reading) && step.reading.value]) {
      if (typeof value === 'string' && value && value.length <= goal.length) goal = goal.replaceAll(value, '…');
    }
  }
  goal = goal.trim().replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|(?:\d[ -]?){4,}|[a-z\d_-]{32,}/gi, '…');
  const sensitive = goal.search(sensitiveText);
  if (sensitive >= 0) goal = goal.slice(0, sensitive) + '…';
  return { goal, platform, steps: steps.map(summarize) };
}

// Desktop/CLI callers redact before crossing the network. Keep the recording
// shape so the service can apply the same checks to every request.
export function guideRequest(goal: string, recording: unknown) {
  const evidence = guideEvidence(goal, recording);
  const steps = evidence.steps.map(({ action, app, target, role, landmarks, direction, checkedBefore, checked, state }) => ({
    action, ...(app && { app }), ...(target && { label: target }), ...(direction && { direction }),
    ...(role && { role }),
    ...(landmarks && { screen: { anchors: landmarks.map(label => ({ label })) } }),
    ...(checkedBefore !== undefined && { reading: { checked: checkedBefore } }),
    ...(checked !== undefined && { checked }), ...(state && { state }),
  }));
  return { goal: evidence.goal, recording: { platform: evidence.platform, steps } };
}
