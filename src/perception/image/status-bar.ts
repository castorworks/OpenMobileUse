import sharp from 'sharp';
import type { View } from '../../devices/types.js';
import { screenshotSize } from '../capture.js';

// Insets are in device coordinates, which can differ from PNG pixels.
// Only a visible, unambiguous bar in the current portrait view is usable.
function statusBarHeight(view: View) {
  const height = view.recognitionStatusBarHeight ?? view.visualStatusBarHeight;
  if (view.rotation !== 0 || !(view.width < view.height) || !height || !Number.isSafeInteger(height) ||
      height < 0 || height >= view.width / 4) return 0;
  return height;
}

export function statusBarFraction(view: View) {
  return statusBarHeight(view) / view.height || 0;
}

// Preserve the full coordinate space. Partial rows at the boundary may
// contain application pixels. The original stays with the observation for
// safety checks, previews, recording and matching live taps to their anchors.
export async function recognitionImage(view: View, png: Buffer, includeStatusBar = false) {
  const bar = includeStatusBar ? 0 : statusBarHeight(view);
  if (!bar) return png;
  const { width, height } = screenshotSize(png, view);
  const top = Math.floor(bar * height / view.height);
  if (!top) return png;
  return sharp(png, { limitInputPixels: 32_000_000 })
    .extract({ left: 0, top, width, height: height - top })
    .extend({ top, bottom: 0, left: 0, right: 0, background: 'white' })
    .png({ compressionLevel: 1 }).toBuffer()
    .catch(() => { throw Error('INVALID_PNG'); });
}
