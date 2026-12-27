const hints: Record<string, { en: string; 'zh-CN': string }> = {
  PORT_IN_USE: {
    en: 'Choose a free local forwarding port. For iOS set OMU_WDA_PORT.',
    'zh-CN': '请选择空闲的本地转发端口。连接 iOS 设备时可设置 OMU_WDA_PORT。',
  },
  DEVICE_BUSY: {
    en: 'Wait for the current command to finish on this device.',
    'zh-CN': '请等此设备上的当前命令执行完毕。',
  },
  DEVICE_OFFLINE: {
    en: 'Reconnect the device and check its USB debugging connection.',
    'zh-CN': '请重新连接设备并检查 USB 调试连接。',
  },
  DEVICE_UNAVAILABLE: {
    en: 'Check the USB cable and confirm the target appears in devices.',
    'zh-CN': '请检查 USB 数据线，并确认设备出现在 omu devices 的列表中。',
  },
  DEVICE_LOCKED: {
    en: 'Unlock the phone and keep it connected.',
    'zh-CN': '请解锁手机并保持连接。',
  },
  LOCK_STATE_UNAVAILABLE: {
    en: 'Could not verify that the phone is unlocked. Check its connection and refresh the screen.',
    'zh-CN': '无法确认手机已解锁，请检查设备连接并刷新画面。',
  },
  DEVICE_AUTH_REQUIRED: {
    en: 'Complete the unlock verification on the phone.',
    'zh-CN': '请在手机上完成解锁验证。',
  },
  KEYBOARD_UNAVAILABLE: {
    en: 'Hide the keyboard on the phone.',
    'zh-CN': '请在手机上收起键盘。',
  },
  KEYBOARD_DISMISS_UNVERIFIED: {
    en: 'Check whether the keyboard is still visible on the phone.',
    'zh-CN': '请在手机上确认键盘是否已收起。',
  },
  SENSITIVE_OR_BLOCKED_SCREEN: {
    en: 'Could not confirm it’s safe to interact with this screen. Check the phone and try again.',
    'zh-CN': '暂时无法确认当前页面能否安全操作。请检查手机画面后重试。',
  },
  DEVICE_IDENTITY_CONFLICT: {
    en: 'The connection now identifies a different phone. Refresh devices and verify the selected phone.',
    'zh-CN': '当前连接对应的手机已改变，请刷新设备并核对所选手机。',
  },
  AUTHORIZATION_REQUIRED: {
    en: 'Unlock the device and confirm debugging authorization or trust.',
    'zh-CN': '请解锁设备并确认调试授权或信任此电脑。',
  },
  WDA_SIGNING_FAILED: {
    en: 'Check the WDA signing team, provisioning profile and device trust.',
    'zh-CN': '请检查 WDA 的签名团队、描述文件和设备信任状态。',
  },
  WDA_SESSION_FAILED: {
    en: 'Check Developer Mode and the Xcode WebDriverAgent build log.',
    'zh-CN': '请检查开发者模式和 Xcode 中的 WebDriverAgent 构建日志。',
  },
  APPIUM_UNREACHABLE: {
    en: 'Start the Appium service at the configured loopback URL.',
    'zh-CN': '请在已配置的本地回环地址上启动 Appium 服务。',
  },
  APPIUM_SESSION_UNAVAILABLE: {
    en: 'The device session ended. Capture the current screen before continuing.',
    'zh-CN': '设备会话已结束，请重新采集画面并核对操作结果。',
  },
  DEVICE_SESSION_CLOSE_FAILED: {
    en: 'The service is retrying cleanup. Run device diagnostics to check the session again.',
    'zh-CN': '服务会自动重试清理，可运行设备诊断重新核对会话。',
  },
  TOOL_NOT_FOUND: {
    en: 'Install the platform tool or correct its configured path.',
    'zh-CN': '请安装该平台所需工具，或修正工具路径。',
  },
};

export function diagnosticHint(locale: 'en' | 'zh-CN', code: string) {
  return Object.hasOwn(hints, code) ? hints[code][locale] : undefined;
}
