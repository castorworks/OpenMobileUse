import sharp from 'sharp';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Point, StepDevice, View } from '../../devices/types.js';
import { ActionExecutor } from '../../execution/executor.js';
import { observationId, screenAvailable } from '../../execution/guards.js';
import { observationImage, sameVerifiedEditorWindow, sameVerifiedVisualWindow } from '../../perception/capture.js';
import { recognizeScreenText, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { wechatNavigationTarget } from '../../perception/ocr/wechat-navigation.js';

export const wechatPackage = 'com.tencent.mm';
const routes = ['wechatHome', 'wechatDiscovery', 'wechatSearch', 'wechatGlobalSearch'] as const;
export type WechatRoute = typeof routes[number];
export function isWechatRoute(value: unknown): value is WechatRoute {
  return routes.some(route => route === value);
}

const home = '.ui.LauncherUI';
const chat = '.ui.chatting.ChattingUI';
const globalSearch = '.plugin.fts.ui.FTSMainUI';
const publicSearch = '.plugin.webview.ui.tools.fts.MMFTSSOSHomeWebViewUI';
const activity = (v: View) => v.window.replace(/^com\.tencent\.mm(?=\.)/, '');
const width = 1080;
const compact = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '');

function samePage(first: View, second: View, window: string) {
  for (const v of [first, second]) {
    screenAvailable(v);
    if (v.app !== wechatPackage || activity(v) !== window || v.rotation !== 0 || v.visualMotion ||
        v.controls.some(c => /Dialog|Alert|Sheet/.test(c.role))) return false;
  }
  return first.window === second.window && first.windowIdentity === second.windowIdentity &&
    first.width === second.width && first.height === second.height;
}

// Only inspect the fixed tab strip until the selected Discovery tab is
// proven. No conversation title, message or contact name enters the planner.
async function tabs(device: StepDevice, view: View, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  const png = await observationImage(device, view);
  const image = sharp(png).resize({ width }).removeAlpha().toColourspace('srgb');
  const { data, info } = await image.clone().raw().toBuffer({ resolveWithObject: true });
  const height = info.height;
  if (height < 1900 || height > 2550) throw Error('WECHAT_TABS_UNVERIFIED');
  const bottom = data.subarray((height - 135) * width * 3);
  const tab = async (index: number, label: string) => {
    const w = 140, h = 60, left = Math.round((index + .5) * width / 4 - w / 2), top = height - 65;
    const crop = await image.clone().extract({ left, top, width: w, height: h }).png().toBuffer();
    const [line, other] = await recognize(crop, { width: w, height: h, singleLine: true }, signal);
    signal.throwIfAborted();
    if (!line || other || compact(line.text) !== label || !(line.confidence >= .8 && line.confidence <= 1) ||
        !(line.x > .22 && line.x < .78 && line.y > .1 && line.y < .9)) throw Error('WECHAT_TABS_UNVERIFIED');
    return { x: (left + line.x * w) / width, y: (top + line.y * h) / height };
  };
  const chats = await tab(0, '微信'), discover = await tab(2, '发现');
  if (Math.abs(chats.y - discover.y) > .006) throw Error('WECHAT_TABS_UNVERIFIED');
  // The active tab has green icon and label ink. Never infer selection
  // merely from the presence of a tab label on every launcher page.
  const greens = [0, 0, 0, 0];
  for (let i = 0; i < bottom.length; i += 3) {
    const r = bottom[i], g = bottom[i + 1], b = bottom[i + 2];
    if (g > 125 && g - r > 75 && g - b > 35) greens[Math.floor((i / 3 % width) * 4 / width)]++;
  }
  const selected = greens.findIndex(n => n > 180);
  if (selected < 0 || greens.some((n, i) => i !== selected && n > 90)) throw Error('WECHAT_TABS_UNVERIFIED');
  return { png, image, height, bottom, discover, selected };
}

type Tabs = Awaited<ReturnType<typeof tabs>>;

async function discoveryRows(tab: Tabs, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  if (tab.selected !== 2) throw Error('WECHAT_DISCOVERY_UNVERIFIED');
  // Segment visible lettering in the left title column. Do not assume a
  // particular row count or order of optional entries on different accounts.
  const gray = await tab.image.clone().greyscale().raw().toBuffer();
  const rows: { top: number; bottom: number; left: number; right: number }[] = [];
  for (let y = Math.round(tab.height * .11); y < tab.height - 155; y++) {
    let left = width, right = 0;
    for (let x = 120; x < 520; x++) if (gray[y * width + x] < 135) {
      left = Math.min(left, x);
      right = x;
    }
    if (right - left < 2) continue;
    const last = rows.at(-1);
    if (!last || y - last.bottom > 6) rows.push({ top: y, bottom: y, left, right });
    else {
      last.bottom = y;
      last.left = Math.min(left, last.left);
      last.right = Math.max(right, last.right);
    }
  }
  if (rows.length > 16) throw Error('WECHAT_DISCOVERY_UNVERIFIED');
  const lines: (Point & { text: string; confidence: number })[] = [];
  for (const row of rows) {
    const w = row.right - row.left + 1, h = row.bottom - row.top + 1;
    if (w < 100 || w > 168 || h < 25 || h > 62 || row.left < 125 || row.left > 210) continue;
    const x = Math.round((row.left + row.right) / 2), y = Math.round((row.top + row.bottom) / 2);
    const crop = await tab.image.clone().extract({ left: x - 100, top: y - 45, width: 200, height: 90 }).png().toBuffer();
    const [line, extra] = await recognize(crop, { width: 200, height: 90, singleLine: true }, signal);
    signal.throwIfAborted();
    if (!line || extra || !(line.x > .32 && line.x < .68 && line.y > .23 && line.y < .77)) continue;
    lines.push({ text: compact(line.text), confidence: line.confidence, x: x / width, y: y / tab.height });
  }
  const label = (name: string) => {
    const [line, other] = lines.filter(l => l.text === name);
    if (line && !other && line.confidence >= .8 && line.confidence <= 1) return { x: line.x, y: line.y };
  };
  const video = label('视频号'), scan = label('扫一扫');
  if (!video || !scan || scan.y - video.y < .04 || Math.abs(video.x - scan.x) > .035)
    throw Error('WECHAT_DISCOVERY_UNVERIFIED');
  const direct = label('搜一搜');
  return { video, direct: direct && Math.abs(direct.x - scan.x) < .035 && direct.y > scan.y + .04 ? direct : undefined };
}

function samePoint(a: Point, b: Point) {
  return Math.abs(a.x - b.x) < .003 && Math.abs(a.y - b.y) < .003;
}

async function verifiedTabs(device: StepDevice, a: View, b: View, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  if (!samePage(a, b, home) || !sameVerifiedVisualWindow(a, b)) throw Error('WECHAT_HOME_UNVERIFIED');
  const [first, second] = await Promise.all([tabs(device, a, signal, recognize), tabs(device, b, signal, recognize)]);
  if (!first.bottom.equals(second.bottom) || first.selected !== second.selected || !samePoint(first.discover, second.discover))
    throw Error('STALE_OBSERVATION');
  return [first, second] as const;
}

async function searchPoint(route: WechatRoute, view: View, tab: Tabs, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  const { direct } = await discoveryRows(tab, signal, recognize);
  if (route === 'wechatSearch') {
    if (!direct) throw Error('WECHAT_SEARCH_ENTRY_UNAVAILABLE');
    return direct;
  }
  const hit = await wechatNavigationTarget(view, tab.png, '搜索', signal,
    (png, size, signal) => recognize(png, { ...size, singleLine: true }, signal));
  if (hit?.kind !== 'open') throw Error('WECHAT_GLOBAL_SEARCH_UNAVAILABLE');
  return hit;
}

// The right side of the Channels entry may animate. Verify the fixed label
// and selected tab instead of requiring the entire Discovery page to freeze.
export async function tapWechatChannels(device: StepDevice, identity: string, a: View, b: View,
  read: () => Promise<View>, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  let pair = await verifiedTabs(device, a, b, signal, recognize);
  if (pair[1].selected !== 2) {
    a = (await runWechatRoute(device, identity, 'wechatDiscovery', a, b, false, read, signal, recognize)).view;
    b = await read();
    pair = await verifiedTabs(device, a, b, signal, recognize);
  }
  const [first, second] = await Promise.all(pair.map(tab => discoveryRows(tab, signal, recognize)));
  if (!samePoint(first.video, second.video)) throw Error('STALE_OBSERVATION');
  const reference = pair[1];
  const strip = { left: 110, top: Math.round(second.video.y * reference.height) - 45, width: 250, height: 90 };
  const pixels = await reference.image.clone().extract(strip).raw().toBuffer();
  await new ActionExecutor(device, identity, signal).tapWhen(async fresh => {
    if (!samePage(b, fresh, home) || !sameVerifiedVisualWindow(b, fresh)) throw Error('STALE_OBSERVATION');
    const current = sharp(await observationImage(device, fresh)).resize({ width }).removeAlpha().toColourspace('srgb');
    const [label, bottom] = await Promise.all([
      current.clone().extract(strip).raw().toBuffer(),
      current.clone().extract({ left: 0, top: reference.height - 135, width, height: 135 }).raw().toBuffer(),
    ]);
    if (!label.equals(pixels) || !bottom.equals(reference.bottom)) throw Error('STALE_OBSERVATION');
    return second.video;
  });
}

// Only the exact declared destination counts. Global search may immediately
// open its keyboard. Read the same ordinary IME owner on both observations.
async function confirmSearch(device: StepDevice, window: string, read: () => Promise<View>, signal: AbortSignal) {
  const a = await read();
  if (a.app !== wechatPackage || activity(a) !== window) return;
  const editor = a.visualEditorInactive === false ? await device.focusedInput?.read(a, signal) : undefined;
  const b = await read();
  if (!samePage(a, b, window)) return;
  if (!a.visualFallback && !b.visualFallback) return b;
  if (sameVerifiedVisualWindow(a, b)) return b;
  if (editor && sameVerifiedEditorWindow(a, b, editor, await device.focusedInput?.read(b, signal))) return b;
}

export async function runWechatRoute(
  device: StepDevice, identity: string, route: WechatRoute, first: View, second: View, switched: boolean,
  read: () => Promise<View>, signal: AbortSignal, recognize: ScreenTextRecognizer = recognizeScreenText,
) {
  const executor = new ActionExecutor(device, identity, signal);
  signal.throwIfAborted();
  if (route === 'wechatHome' && activity(first) === chat) {
    if (!switched || !samePage(first, second, chat) || !sameVerifiedVisualWindow(first, second))
      throw Error('WECHAT_CHAT_RECOVERY_UNAVAILABLE');
    await executor.execute({ kind: 'back' }, fresh => {
      if (!sameVerifiedVisualWindow(second, fresh) || !samePage(second, fresh, chat)) throw Error('STALE_OBSERVATION');
    });
  } else {
    const [a, b] = await verifiedTabs(device, first, second, signal, recognize);
    if (route === 'wechatHome') return { action: 'observed', view: second };
    if (route === 'wechatDiscovery' && a.selected === 2) {
      await Promise.all([discoveryRows(a, signal, recognize), discoveryRows(b, signal, recognize)]);
      return { action: 'observed', view: second };
    }
    let point = b.discover;
    if (route !== 'wechatDiscovery') {
      const [one, two] = await Promise.all([searchPoint(route, first, a, signal, recognize),
        searchPoint(route, second, b, signal, recognize)]);
      if (!samePoint(one, two) || observationId(identity, first) !== observationId(identity, second))
        throw Error('STALE_OBSERVATION');
      point = two;
    }
    await executor.tapWhen(async fresh => {
      if (!samePage(second, fresh, home) || !sameVerifiedVisualWindow(second, fresh)) throw Error('STALE_OBSERVATION');
      if (route === 'wechatDiscovery') {
        const png = await observationImage(device, fresh);
        const bottom = await sharp(png).resize({ width }).removeAlpha().toColourspace('srgb')
          .extract({ left: 0, top: b.height - 135, width, height: 135 }).raw().toBuffer();
        if (!bottom.equals(b.bottom)) throw Error('STALE_OBSERVATION');
      } else if (observationId(identity, second) !== observationId(identity, fresh)) throw Error('STALE_OBSERVATION');
      return { x: point.x, y: point.y };
    });
  }
  // Only retry reads. A delayed or absent result never sends another tap or Back.
  for (const delay of [180, 300, 600]) {
    await sleep(delay, undefined, { signal });
    if (route === 'wechatSearch' || route === 'wechatGlobalSearch') {
      const view = await confirmSearch(device, route === 'wechatSearch' ? publicSearch : globalSearch, read, signal);
      if (view) return { action: 'dispatched', view };
    } else {
      const a = await read(), b = await read();
      if (!samePage(a, b, home) || !sameVerifiedVisualWindow(a, b)) continue;
      const pair = await verifiedTabs(device, a, b, signal, recognize);
      if (route === 'wechatDiscovery') {
        if (pair[0].selected !== 2) continue;
        await Promise.all(pair.map(tab => discoveryRows(tab, signal, recognize)));
      }
      return { action: 'dispatched', view: b };
    }
  }
  throw Error('WECHAT_ROUTE_UNVERIFIED');
}
