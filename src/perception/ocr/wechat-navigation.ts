import sharp from 'sharp';
import type { View } from '../../devices/types.js';
import { screenshotSize } from '../capture.js';
import { imageTarget, type ImageTarget } from '../image/matching.js';
import { recognizeScreenText, type ScreenTextRecognizer } from './text.js';
import { wechatSearchHeader } from './video-search.js';

type Target = { kind: 'open' | 'recent' | 'videos'; x: number; y: number; label: string };
const width = 1080;

export async function wechatScreenLines(png: Buffer, signal: AbortSignal, recognize = recognizeScreenText) {
  // Use both OCR slots on a tall viewport. Overlap the seam so even a
  // centred dialog retains complete lines. Gate positions are screen-relative.
  const screen = sharp(png).resize({ width: 720, withoutEnlargement: true }).greyscale();
  const { data, info } = await screen.raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const mid = Math.floor(height / 2), margin = Math.min(mid, Math.ceil(width / 9));
  async function scan(top: number, bottom: number) {
    const image = await sharp(data.subarray(top * width, bottom * width),
      { raw: { width, height: bottom - top, channels: 1 } }).png().toBuffer();
    const lines = await recognize(image, { width, height: bottom - top }, signal);
    return lines.map(line => ({ ...line, y: (top + (bottom - top) * line.y) / height }));
  }
  const parts = await Promise.allSettled([scan(0, mid + margin), scan(mid - margin, height)]);
  signal.throwIfAborted();
  return parts.flatMap(part => {
    if (part.status === 'rejected') throw part.reason;
    return part.value;
  });
}

// Keep the replay patch within the selected label. A centre patch can
// include a moving row immediately below the pinned tab after a scroll.
export async function videoTabAnchor(view: View, png: Buffer, mark: { top: number; left: number; right: number }) {
  for (const inset of [65, 55, 44]) {
    const point = { x: (mark.left + mark.right) / (2 * width), y: (mark.top - inset) * view.width / (width * view.height) };
    try {
      return await imageTarget(png, point);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'VISUAL_TARGET_UNCLEAR')) throw error;
    }
  }
}

// Group the ink in a single toolbar row. Keep the vertical bounds too so a
// divider or a small status icon cannot stand in for a glyph or button.
function groups(data: Buffer, left: number, right: number, top: number, bottom: number, gap: number, threshold: number) {
  const boxes: { left: number; top: number; right: number; bottom: number }[] = [];
  for (let x = left; x < right; x++) {
    for (let y = top; y < bottom; y++) {
      if (data[y * width + x] >= threshold) continue;
      const box = boxes.at(-1);
      if (!box || x - box.right > gap + 1) boxes.push({ left: x, top: y, right: x, bottom: y });
      else {
        box.right = x;
        box.top = Math.min(box.top, y);
        box.bottom = Math.max(box.bottom, y);
      }
    }
  }
  return boxes;
}

function magnifier(data: Buffer, height: number) {
  const icons = groups(data, 700, 1060, Math.round(height * .05), Math.round(height * .094), 2, 135);
  const matches = icons.filter(({ left, top, right, bottom }) => {
    const size = right - left + 1;
    if (size < 39 || size > 58 || Math.abs(size - (bottom - top + 1)) > 4) return false;
    const r = Math.round(size * .405), cx = left + r, cy = top + r;
    const ink = (x: number, y: number) => data[Math.round(y) * width + Math.round(x)] < 140;
    // A hollow ring with a solid diagonal handle, distinct from the nearby (+).
    for (let i = 0; i < 16; i++) {
      const dx = Math.cos(i * Math.PI / 8), dy = Math.sin(i * Math.PI / 8);
      if (ink(cx + dx * r / 2, cy + dy * r / 2) ||
          ![-2, -1, 0, 1, 2].some(d => ink(cx + dx * (r + d), cy + dy * (r + d)))) return false;
    }
    return [r, r + 2, r + 4].every(d => ink(cx + d, cy + d));
  });
  if (matches.length !== 1) return;
  const box = matches[0];
  return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
}

async function locate(
  view: View, png: Buffer, height: number, query: string, signal: AbortSignal, recognize: ScreenTextRecognizer,
): Promise<Target | undefined> {
  const window = view.window.replace(/^com\.tencent\.mm\//, '');
  const activity = window.replace(/^com\.tencent\.mm\./, '.');
  if (activity !== '.ui.LauncherUI' && activity !== '.plugin.fts.ui.FTSMainUI') {
    const header = await wechatSearchHeader({ ...view, window }, png, signal, recognize);
    if (!header || header.selected || !await header.matchesQuery(query)) return;
    const { mark, data, read } = header;
    const labels = groups(data, 0, width, mark.top - 88, mark.top - 17, 22, 205);
    const matches: Target[] = [];
    for (const { left, right, top, bottom } of labels) {
      if (right >= mark.left && left < mark.right) continue;
      if (right - left < 58 || right - left > 94 || bottom - top < 27 || bottom - top > 54) continue;
      const x = Math.round((left + right) / 2);
      if (x < 64 || x > width - 64) continue;
      const tab = await read(x - 64, mark.top - 102, 128, 95);
      if (tab?.replace(/\s/g, '') === '视频') matches.push({ kind: 'videos', label: '视频', x, y: (top + bottom) / 2 });
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  const screen = sharp(png).resize({ width });
  const data = await screen.clone().greyscale().raw().toBuffer();
  async function read(left: number, top: number, width: number, height: number) {
    signal.throwIfAborted();
    const crop = await screen.clone().extract({ left, top, width, height }).png().toBuffer();
    const [line, extra] = await recognize(crop, { width, height }, signal);
    signal.throwIfAborted();
    if (!extra && line?.confidence >= .8 && line.x > 0 && line.x < 1 && line.y > 0 && line.y < 1)
      return { label: line.text.normalize('NFKC').trim(), x: left + line.x * width, y: top + line.y * height };
  }
  if (activity === '.ui.LauncherUI') {
    const point = magnifier(data, height);
    if (!point) return;
    // LauncherUI can also host a conversation. Require the main navigation bar.
    const chats = await read(65, height - 65, 140, 60);
    const discover = await read(605, height - 65, 140, 60);
    if (chats?.label.replace(/\s/g, '') !== '微信' || discover?.label.replace(/\s/g, '') !== '发现') return;
    return { ...point, kind: 'open', label: '搜索' };
  }

  const heading = await read(20, Math.round(height * .165) - 42, 238, 87);
  if (heading?.label.replace(/\s/g, '') !== '最近在搜') return;
  const matches: Target[] = [];
  // Only accept consecutive history rows carrying a clock at the left.
  // A matching suggestion or trending query further down is not history.
  for (let i = 0; i < 5; i++) {
    const top = Math.round(heading.y) + 43 + i * 90;
    const [clock, extra] = groups(data, 35, 89, top, top + 90, 2, 222);
    if (extra || !clock || clock.right - clock.left < 30 || clock.right - clock.left > 42 ||
        clock.bottom - clock.top < 30 || clock.bottom - clock.top > 42) break;
    const row = await read(91, top, 900, 90);
    if (row?.label === query && Math.abs(row.y - (clock.top + clock.bottom) / 2) < 15)
      matches.push({ ...row, kind: 'recent' });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export async function wechatNavigationTarget(
  view: View, png: Buffer, query: string, signal: AbortSignal, recognize: ScreenTextRecognizer = recognizeScreenText,
): Promise<(Target & { anchor: ImageTarget }) | undefined> {
  signal.throwIfAborted();
  const term = query.normalize('NFKC').trim();
  if (!term || view.app !== 'com.tencent.mm' || !view.visualFallback || !view.windowIdentity || view.rotation !== 0) return;
  try {
    const size = screenshotSize(png, view);
    const height = Math.round(size.height * width / size.width);
    if (height < 1900 || height > 2550) return;
    const target = await locate(view, png, height, term, signal, recognize);
    signal.throwIfAborted();
    if (!target) return;
    const point = { x: target.x / (width - 1), y: target.y / (height - 1) };
    const anchor = await imageTarget(png, point);
    signal.throwIfAborted();
    return { ...target, ...point, anchor };
  } catch {
    signal.throwIfAborted();
  }
}
