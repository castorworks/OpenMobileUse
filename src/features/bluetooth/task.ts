export const bluetoothTask = 'settings.bluetoothRoundTrip';

// Opening Settings alone cannot answer a direct switch-state question.
// Limit this check to explicit readings, leaving app launches and searches alone.
export function asksBluetoothState(request: string) {
  const text = request.normalize('NFKC').trim();
  return /^(?:(?:请|帮我|麻烦|现在|当前|查看|看看|检查|确认|读取|告诉我|手机的?)\s*)*蓝牙(?:的|开关|现在|当前)*\s*(?:状态|是否|有没有|开没开|开着吗|开了吗|关了吗)/u.test(text) ||
    /^(?:please\s+)?(?:(?:check|read|show|tell me)\s+(?:the\s+)?bluetooth\s+(?:state|status)|is\s+bluetooth\s+(?:on|off|enabled|disabled))\b/i.test(text);
}
const goal = '从系统设置首页进入蓝牙设置，确认蓝牙开关状态后返回设置首页。全程保持开关原值。';
const checks = ['baseline', 'arrived', 'returned', 'statePreserved', 'finalHome'] as const;
export const bluetoothDefinition = {
  id: bluetoothTask,
  goal,
  checks,
  apps: {
    ios: 'com.apple.Preferences',
    android: 'com.android.settings',
    harmony: 'com.huawei.hmos.settings',
  },
  actions: ['tap', 'back', 'wait', 'finish', 'request_help'],
  limits: { turns: 20, ms: 120000 },
};
