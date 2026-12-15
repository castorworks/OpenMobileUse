import type { Element } from '@xmldom/xmldom';
import type { Screen } from '../../features/bluetooth/navigation.js';
import { parseXmlLayout } from '../../perception/layout/native.js';
import type { Locator } from './protocol.js';

export type SettingsView = Screen & { forward?: Locator; back?: Locator };
export const other: SettingsView = { page: 'other' };

export function settingsNodes(source: string) {
  return Array.from(parseXmlLayout(source).getElementsByTagName('*'));
}

export function geometry(node: Element) {
  return ['x', 'y', 'width', 'height', 'bounds'].map(key => node.getAttribute(key) || '').join(',');
}
