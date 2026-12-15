import { geometry, other, settingsNodes, type SettingsView } from '../appium/settings.js';

export function classifyIOSSettings(source: string): SettingsView {
  const nodes = settingsNodes(source);
  const visible = nodes.filter((n) => n.getAttribute('visible') === 'true');
  if (
    visible.some((n) =>
      ['XCUIElementTypeAlert', 'XCUIElementTypeSheet'].includes(n.getAttribute('type') || ''),
    )
  )
    return other;
  const match = (type: string, name: string) =>
    visible.filter(
      (n) => n.getAttribute('type') === 'XCUIElementType' + type && n.getAttribute('name') === name,
    );
  if (
    match('Button', 'com.apple.settings.bluetooth').length === 1 &&
    match('Button', 'com.apple.settings.wifi').length === 1
  ) {
    const rows = visible.filter(
      (n) =>
        n.getAttribute('type') === 'XCUIElementTypeButton' &&
        ['com.apple.settings.wifi', 'com.apple.settings.bluetooth'].includes(
          n.getAttribute('name') || '',
        ),
    );
    return {
      page: 'home',
      marker: 'com.apple.settings.bluetooth',
      entries: rows.map((n) => {
        const key = n.getAttribute('name')!;
        const allowed = key === 'com.apple.settings.bluetooth';
        // The full accessibility label can contain the current SSID or accessory name.
        const title = Array.from(n.getElementsByTagName('XCUIElementTypeStaticText'))
          .map((text) => text.getAttribute('label'))
          .find((text) => ['蓝牙', 'Bluetooth', 'Wi-Fi', '无线局域网', 'WLAN'].includes(text || ''));
        return { key, allowed, label: title || (allowed ? 'Bluetooth' : 'Wi-Fi') };
      }),
      layoutKey: rows.map(geometry).join('/'),
      forward: { using: 'accessibility id', value: 'com.apple.settings.bluetooth' },
    };
  }
  const toggles = match('Switch', 'BLUETOOTH');
  const value = toggles[0]?.getAttribute('value');
  if (
    toggles.length === 1 &&
    (value === '0' || value === '1') &&
    match('Button', 'BackButton').length === 1
  )
    return {
      page: 'bluetooth',
      bluetooth: value === '1',
      marker: 'BLUETOOTH',
      layoutKey: geometry(match('Button', 'BackButton')[0]) + '/' + geometry(toggles[0]),
      back: { using: 'accessibility id', value: 'BackButton' },
    };
  // iOS 18 exposes localized names for the switch and the parent-page back button.
  for (const [title, parent] of [
    ['Bluetooth', 'Settings'],
    ['蓝牙', '设置'],
  ]) {
    const bars = [...match('NavigationBar', 'Bluetooth'), ...match('NavigationBar', '蓝牙')];
    const switches = match('Switch', title);
    const buttons = match('Button', parent);
    const state = switches[0]?.getAttribute('value');
    if (
      bars.length === 1 &&
      buttons.length === 1 &&
      switches.length === 1 &&
      bars[0].contains(buttons[0]) &&
      (state === '0' || state === '1')
    ) {
      return {
        page: 'bluetooth',
        bluetooth: state === '1',
        marker: title + ' navigation bar + switch',
        layoutKey: geometry(buttons[0]) + '/' + geometry(switches[0]),
        back: {
          using: '-ios predicate string',
          value: `type == "XCUIElementTypeButton" AND name == "${parent}" AND visible == 1`,
        },
      };
    }
  }
  return other;
}
