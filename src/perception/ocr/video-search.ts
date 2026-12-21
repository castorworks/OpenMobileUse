import sharp from 'sharp';
import type { View } from '../../devices/types.js';
import { wechatSearchWindow } from '../../devices/android/visual-motion.js';
import { recognizeScreenText, type ScreenTextRecognizer } from './text.js';

// The tab strip scrolls horizontally. Locate the underline first, then
// read only the tab immediately above it. Body text and inactive tabs
// must never prove a search, even if they contain both expected strings.
export async function wechatSearchHeader(
  view: View, png: Buffer, signal: AbortSignal,
  recognize: ScreenTextRecognizer = recognizeScreenText,
) {
  if (!view.visualFallback || !wechatSearchWindow(view)) return;
  signal.throwIfAborted();
  try {
    const width = 1080;
    const height = Math.round(view.height * width / view.width);
    if (height < 1900 || height > 2550) return;
    const header = await sharp(png).resize({ width }).greyscale()
      .extract({ left: 0, top: 0, width, height: Math.round(height * 0.19) })
      .raw().toBuffer({ resolveWithObject: true });
    const { data, info } = header;
    if (info.channels !== 1) return;
    const marks: { left: number; top: number; right: number }[] = [];
    for (let y = Math.round(height * 0.145); y < height * 0.18; y++) {
      if (marks.length && y > marks.at(-1)!.top + 1) break;
      let start = 0;
      for (let x = 0; x < width; x++) {
        if (data[y * width + x] < 100) continue;
        if (x - start >= 95 && x - start <= 185) marks.push({ left: start, top: y, right: x });
        start = x + 1;
      }
    }
    const mark = marks[0];
    if (marks.length < 3 || marks.length > 10 || marks.some(({ left, top, right }, i) =>
      top !== mark.top + i || Math.abs(left - mark.left) > 3 || Math.abs(right - mark.right) > 3)) return;

    const read = async (left: number, top: number, width: number, height: number) => {
      signal.throwIfAborted();
      const image = await sharp(png).resize({ width: info.width }).extract({ left, top, width, height }).png().toBuffer();
      const [line, extra] = await recognize(image, { width, height, singleLine: true }, signal);
      signal.throwIfAborted();
      if (!extra && line?.confidence >= 0.75) return line.text.normalize('NFKC').trim();
    };
    const tab = await read(mark.left - 12, mark.top - 101, mark.right - mark.left + 24, 95);
    async function matchesQuery(query: string) {
      // Reject a cut-off query instead of treating a visible prefix as exact.
      const top = Math.round(height * 0.08) - 50;
      for (let y = top; y < top + 96; y++)
        if (data.subarray(y * width + 605, y * width + 642).some(n => n < 160)) return false;
      const term = await read(122, top, 502, 96).catch(() => {
        signal.throwIfAborted();
        return undefined;
      });
      return !!term && term === query.normalize('NFKC').trim();
    }
    return { selected: tab?.replace(/\s/g, '') === '视频', matchesQuery, mark, data, read };
  } catch {
    signal.throwIfAborted();
  }
}

export async function videoSearchMatches(
  view: View, png: Buffer | undefined, query: string, signal: AbortSignal,
  recognize: ScreenTextRecognizer = recognizeScreenText,
) {
  if (!png || !query) return false;
  try {
    const header = await wechatSearchHeader(view, png, signal, recognize);
    return !!header?.selected && await header.matchesQuery(query);
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
