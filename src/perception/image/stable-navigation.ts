import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { pngSize } from '../capture.js';
import type { scanIcons } from '../iconlens.js';

type Icon = Awaited<ReturnType<typeof scanIcons>>['icons'][number];
type NavigationIcon = 'magnifying-glass' | 'chevron-left' | 'arrow-left';
export type StableNavigation = {
  name: NavigationIcon;
  x: number;
  y: number;
  matches: (fresh: Buffer) => Promise<boolean>;
};

// Require actual strokes inside the detection. A flat patch, a dimmed
// silhouette or an isolated bright pixel is insufficient even at high scores.
function visibleIcon(pixels: Buffer, width: number, inset: number, box: number[]) {
  const [left, top, right, bottom] = box.map(Math.round);
  const light: number[] = [];
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = ((y - inset) * width + x) * 4;
      light.push((pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4);
    }
  }
  light.sort((a, b) => a - b);
  return light[Math.floor(light.length * .94)] - light[Math.floor(light.length * .06)] >= 60;
}

// Compare the whole app toolbar, including the icon's surroundings, to a
// fixed reference. No re-location or tolerance for overlays, moving tabs,
// or a change of the selected tab. The caller verifies window and insets.
async function toolbar(png: Buffer, width: number, height: number, top: number, end: number, box: number[]) {
  try {
    const size = pngSize(png);
    if (size.width !== width || size.height !== height) return;
    const pixels = await sharp(png, { limitInputPixels: 32_000_000 })
      .extract({ left: 0, top, width, height: end - top })
      .toColourspace('srgb').ensureAlpha().raw().toBuffer();
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return;
    if (!visibleIcon(pixels, width, top, box)) return;
    return createHash('sha256').update(pixels).digest('hex');
  } catch {
    return;
  }
}

// Only the preselected navigation action on a verified portrait screen
// can use this exception. Body labels and arbitrary coordinates never can.
export async function stableNavigation(
  first: Buffer, second: Buffer, icons: readonly Icon[], bar: number, kind: 'search' | 'back' = 'search',
): Promise<StableNavigation | undefined> {
  let size;
  try { size = pngSize(first); } catch { return; }
  const { width, height } = size;
  const inset = Math.ceil(bar * height);
  if (width >= height || !Number.isFinite(bar) || inset < 1 || inset >= width / 4 ||
      (kind !== 'search' && kind !== 'back')) return;
  if (icons.some(icon => !Array.isArray(icon.bbox) || icon.bbox.length !== 4 || !icon.bbox.every(Number.isFinite))) return;
  const limit = Math.min(.14 * height, inset + .18 * width);
  // Count weak and conflicting candidates before applying the score cutoff.
  const [icon, duplicate] = icons.filter((item): item is Icon & { name: NavigationIcon } =>
    item.bbox[1] < limit && item.bbox[3] > inset && (kind === 'search' ? item.name === 'magnifying-glass' :
      item.name === 'chevron-left' || item.name === 'arrow-left'));
  if (!icon || duplicate || !Number.isFinite(icon.confidence) || icon.confidence < .9 || icon.confidence > 1) return;
  const box = icon.bbox.slice();
  const [left, top, right, bottom] = box;
  const w = right - left, h = bottom - top;
  const x = (left + right) / (2 * width), y = (top + bottom) / (2 * height);
  if (left < 0 || right > width || top < inset + 2 || bottom > limit ||
      w < Math.max(4, width * .012) || h < Math.max(6, width * .02) ||
      w > width * .1 || h > width * .1 || w / h < .3 || w / h > 1.5 ||
      !(Math.abs(icon.x - x) * width <= 1 && Math.abs(icon.y - y) * height <= 1) ||
      (kind === 'search' ? x < .65 || x > .975 : x < .025 || x > .2)) return;
  if (icons.some(other => {
    const [l, t, r, b] = other.bbox;
    return other !== icon && l < right && r > left && t < bottom && b > top;
  })) return;

  const end = Math.ceil(bottom + Math.max(.022 * width, .4 * h));
  const [anchor, checked] = await Promise.all([first, second].map(png =>
    toolbar(png, width, height, inset, end, box)));
  if (!anchor || checked !== anchor) return;
  return {
    name: icon.name, x, y,
    matches: async fresh => await toolbar(fresh, width, height, inset, end, box) === anchor,
  };
}
