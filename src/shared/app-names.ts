import type { Platform } from '../devices/types.js';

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

export const appNameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function knownAppName(name: string, platform?: Platform) {
  const query = appNameKey(name);
  const catalogs = platform ? [aliases[platform]] : Object.values(aliases);
  return catalogs.some(catalog => catalog && Object.values(catalog).some(labels =>
    labels.some(label => appNameKey(label) === query)));
}

// The same platform-specific name must identify an installed app and its
// observed foreground package, even if it was already open at task start.
export function appNameMatches(platform: Platform, app: string, name: string) {
  const query = appNameKey(name);
  return aliases[platform]?.[app]?.some(label => appNameKey(label) === query) ?? false;
}
