import type { Platform } from '../devices/types.js';
import { deviceSkills } from './registry.js';
import { isAppIdentifier, type InstalledApp, type StepDevice } from '../execution/step-model.js';
import { withObservationSignal } from '../execution/observation.js';

// The conversation tool accepts qualified IDs. The lower-level CLI and
// recording validator also handles single-component module and ability names.
export const launchIdPattern = /^(?:settings|[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+)$/;

// Some versions of bm and Appium return only identifiers. An alias can label
// an installed entry, but it can never create an entry or nominate another OS's ID.
const aliases: Partial<Record<Platform, Record<string, string[]>>> = {
  harmony: {
    'com.xingin.xhs_hos': ['小红书', 'rednote', 'xiaohongshu'],
    'com.tencent.wechat': ['微信', 'WeChat'],
    'com.ss.hm.ugc.aweme': ['抖音', 'Douyin'],
  },
  android: {
    'com.dianping.v1': ['大众点评', 'Dianping'],
    'com.xingin.xhs': ['小红书', 'rednote', 'xiaohongshu'],
    'com.tencent.mm': ['微信', 'WeChat'],
    'com.ss.android.ugc.aweme': ['抖音', 'Douyin'],
  },
};

const key = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// The same platform-specific name must identify an installed app and its
// observed foreground package, even if it was already open at task start.
export function appNameMatches(platform: Platform, app: string, name: string) {
  const query = key(name);
  return aliases[platform]?.[app]?.some(label => key(label) === query) ?? false;
}

// Keep the installed inventory on the host, scoped to one device and turn.
// Only expose matches for the requested name, never the full list.
export function appLookup(device: StepDevice, platform: Platform, signal: AbortSignal) {
  const { listInstalledApps } = deviceSkills(device);
  let inventory: Promise<InstalledApp[] | undefined> | undefined;
  let named = false;
  async function installed(includeNames = false) {
    signal.throwIfAborted();
    if (!listInstalledApps) return;
    if (!inventory || (platform === 'android' && includeNames && !named)) {
      named = includeNames;
      inventory = withObservationSignal(signal, () => listInstalledApps({ includeNames })).catch(() => undefined);
    }
    const apps = await inventory;
    signal.throwIfAborted();
    return apps;
  }
  async function byName(name: string) {
    const query = key(name);
    if (!query) throw Error('INVALID_ARGUMENTS');
    if (['settings', '设置', '系统设置'].includes(query)) return ['settings'];
    const apps = await installed(true);
    const ids = new Set<string>();
    for (const { id, name } of apps ?? []) {
      if (!isAppIdentifier(id) || !launchIdPattern.test(id) || id === 'settings' || id.length > 200) continue;
      if ((name && key(name) === query) || appNameMatches(platform, id, query))
        ids.add(id);
    }
    return [...ids];
  }
  async function byId(id: string) {
    if (id === 'settings') return id;
    if (!launchIdPattern.test(id)) throw Error('INVALID_APP_ID');
    const apps = await installed();
    // If enumeration is unavailable, the driver still verifies the package
    // and entry point before it can dispatch a launch.
    if (apps && !apps.some(app => app.id === id)) throw Error('APP_ID_NOT_LISTED');
    return id;
  }
  return { byName, byId };
}
