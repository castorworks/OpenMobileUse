import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import type { Locator } from '../appium/protocol.js';
import { geometry, other, settingsNodes, type SettingsView } from '../appium/settings.js';

const androidSettings = bluetoothDefinition.apps.android;

export function androidTitle(label: string): Locator {
  return {
    using: '-android uiautomator',
    value: `new UiSelector().packageName("com.android.settings").resourceId("android:id/title").text(${JSON.stringify(label)})`,
  };
}
const navigationLabels = new Set([
  '已连接的设备',
  'Connected devices',
  '连接偏好设置',
  'Connection preferences',
  '蓝牙',
  'Bluetooth',
  '网络和互联网',
  '网络和 Internet',
  'Network & internet',
  '显示',
  'Display',
  '配对新设备',
  'Pair new device',
  '投射',
  'Cast',
  'NFC',
  '打印',
  'Printing',
]);

export function classifyAndroidSettings(source: string): SettingsView {
  const nodes = settingsNodes(source);
  const owned = nodes.filter((n) => n.getAttribute('package') === androidSettings);
  if (
    nodes.some(
      (n) =>
        n.getAttribute('resource-id') === 'android:id/alertTitle' ||
        n.getAttribute('package') === 'com.android.permissioncontroller',
    )
  )
    return other;
  const id = (value: string) => owned.filter((n) => n.getAttribute('resource-id') === value);
  const switchLabel = id(androidSettings + ':id/switch_text');
  const toggle = id('android:id/switch_widget').filter(
    (n) => n.getAttribute('class') === 'android.widget.Switch' && n.getAttribute('checkable') === 'true',
  );
  const checked = toggle[0]?.getAttribute('checked');
  if (
    switchLabel.length === 1 &&
    ['启用蓝牙', '使用蓝牙', 'Use Bluetooth'].includes(switchLabel[0].getAttribute('text') || '') &&
    toggle.length === 1 &&
    (checked === 'true' || checked === 'false')
  )
    return {
      page: 'bluetooth',
      marker: 'switch_text:bluetooth + switch_widget',
      layoutKey: geometry(toggle[0]),
      bluetooth: checked === 'true',
    };
  const routes = [
    { page: 'home', labels: ['已连接的设备', 'Connected devices'] },
    { page: 'connected', labels: ['连接偏好设置', 'Connection preferences'] },
    { page: 'preferences', labels: ['蓝牙', 'Bluetooth'] },
  ] as const;
  for (const route of routes) {
    if (route.page === 'home' && id(androidSettings + ':id/homepage_title').length !== 1) continue;
    const entries = id('android:id/title').filter((n) =>
      route.labels.some((l) => l === n.getAttribute('text')),
    );
    if (entries.length === 1) {
      const label = entries[0].getAttribute('text')!;
      const titles = id('android:id/title');
      const rows = titles.filter((n) => {
        const text = n.getAttribute('text') || '';
        return (
          navigationLabels.has(text) &&
          titles.filter((other) => other.getAttribute('text') === text).length === 1
        );
      });
      return {
        page: route.page,
        marker: 'android:id/title:' + label,
        entries: rows.map((n) => {
          const key = n.getAttribute('text')!;
          return { key, label: key, allowed: route.labels.some((l) => l === key) };
        }),
        layoutKey: rows.map(geometry).join('/'),
        forward: androidTitle(label),
      };
    }
  }
  return other;
}
