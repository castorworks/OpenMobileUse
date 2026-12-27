import sharp from 'sharp';
import type { ScreenTextRecognizer } from '../../perception/ocr/text.js';

const width = 1080;

// Only the informational umbrella sheet has this layout. Never choose its
// settings link, confirmation or "do not remind again" buttons.
export async function channelsReminder(png: Buffer, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  const image = sharp(png, { limitInputPixels: 32000000 }).resize({ width }).removeAlpha().toColourspace('srgb');
  const { data, info: { height } } = await image.clone().raw().toBuffer({ resolveWithObject: true });
  const offset = (x: number, y: number) => (y * width + x) * 3;
  const white = (x: number, y: number) => {
    const i = offset(x, y);
    return data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245;
  };
  let top: number | undefined;
  for (let y = Math.floor(height * .36); y < height - 860; y++) {
    if (!white(540, y) || white(540, y - 1)) continue;
    if (![100, 260, 420, 660, 820, 980].every(x => white(x, y) && white(x, y + 20))) continue;
    let green = 0;
    for (let row = y + 115; row < y + 235; row++) for (let x = 480; x < 600; x++) {
      const i = offset(x, row);
      if (data[i] < 60 && data[i + 1] > 150 && data[i + 2] > 70 && data[i + 1] - data[i + 2] > 50) green++;
    }
    if (green < 1200 || green > 3500) continue;
    top = y;
    break;
  }
  if (top === undefined) return;
  const pixels = [];
  let left = width, right = 0, first = height, last = 0;
  for (let y = top + 35; y <= top + 130; y++) for (let x = 53; x <= 152; x++) {
    const i = offset(x, y);
    if (data[i] >= 160) continue;
    pixels.push({ x, y });
    left = Math.min(left, x);
    right = Math.max(right, x);
    first = Math.min(first, y);
    last = Math.max(last, y);
  }
  const x = (left + right) / 2, y = (first + last) / 2;
  if (pixels.length < 180 || pixels.length > 500 || right - left < 24 || right - left > 38 ||
      Math.abs((right - left) - (last - first)) > 2 || Math.abs(x - 103) > 5 || Math.abs(y - top - 81) > 5 ||
      pixels.some(p => Math.abs(Math.abs(p.x - x) - Math.abs(p.y - y)) > 5) ||
      new Set(pixels.map(p => Number(p.x > x) + 2 * Number(p.y > y))).size !== 4)
    throw Error('WECHAT_CHANNELS_REMINDER_UNVERIFIED');
  const label = async (left: number, start: number, width: number, height: number, expected: string) => {
    const crop = await image.clone().extract({ left, top: start, width, height }).greyscale().png().toBuffer();
    const [line, extra] = await recognize(crop, { width, height, singleLine: true }, signal);
    signal.throwIfAborted();
    return !!line && !extra && line.confidence >= .85 && line.confidence <= 1 &&
      line.text.normalize('NFKC').replace(/\s+/gu, '') === expected;
  };
  if (!await label(110, top + 276, 855, 73, '为呵护未成年人健康成长,微信推出未成') ||
      !await label(340, top + 502, 357, 68, '设置未成年人模式'))
    throw Error('WECHAT_CHANNELS_REMINDER_UNVERIFIED');
  return { x: x / width, y: y / height };
}
