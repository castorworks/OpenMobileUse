import { createHash } from 'node:crypto';
import type { View } from '../types.js';

type Area = NonNullable<View['visualMotion']>;
type Raster = { data: Buffer; width: number; height: number };
export type VisualSample = Raster & { identity: string; fingerprint: string; motion?: Area };

// Compare every channel against a fixed reference. Even small changes must
// not accumulate by repeatedly rolling the reference forward.
function changes({ data, width, height, motion }: VisualSample, current: Buffer, firstRow: number) {
  let left = width, top = height, right = -1, bottom = -1;
  const skipTop = motion ? Math.round(motion.top * height) : height;
  const skipEnd = motion ? Math.round(motion.bottom * height) : height;
  for (let y = firstRow; y < height; y++) {
    const skip = y >= skipTop && y < skipEnd;
    for (let x = 0; x < width; x++) {
      if (skip && motion && x >= motion.left * width && x < motion.right * width) continue;
      const i = 3 * (y * width + x);
      if (Math.abs(data[i] - current[i]) <= 5 && Math.abs(data[i + 1] - current[i + 1]) <= 5 &&
          Math.abs(data[i + 2] - current[i + 2]) <= 5) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0) return;
  if (!motion && right - left <= 2 && bottom - top >= 5 && bottom - top <= 24) return; // blinking caret
  return { left, right, top, bottom };
}

export function wechatSearchWindow(view: View) {
  return view.app === 'com.tencent.mm' && view.rotation === 0 && !!view.windowIdentity &&
    /^(?:com\.tencent\.mm)?\.plugin\.webview\.ui\.tools\.fts\.MMFTS(?:SOSHome|SearchTab)WebViewUI$/.test(view.window);
}

// Recognize the two-column WeChat search layout at the 256px sample scale.
// The active image can be clipped by the tabs or the bottom of the display.
// The other column, gutters, captions and search controls remain protected.
function videoCard(view: View, a: Raster, b: Raster, delta: Area): Area | undefined {
  const { width, height } = a;
  if (!wechatSearchWindow(view) || width !== 256 || height < Math.floor(width * 16 / 9) || height > 600) return;
  const left = delta.left < 128 ? 3 : 129, right = left + 124;
  if (delta.left < left || delta.right >= right || delta.top < height * 0.16 ||
      delta.bottom - delta.top > 166 || delta.right - delta.left < 3) return;

  // A green search button above the tabs distinguishes results from an
  // embedded page in the same WebView activity.
  let green = 0;
  for (let y = Math.floor(height * 0.05); y < height * 0.115; y++) {
    for (let x = 163; x < 250; x++) {
      const i = (y * width + x) * 3;
      if (a.data[i] < 40 && a.data[i + 1] > 150 && a.data[i + 2] < 145) green++;
    }
  }
  if (green < 150) return;
  const gap = (y: number) => {
    for (let i = y * width * 3; i < (y + 1) * width * 3; i++)
      if (a.data[i] < 225 || b.data[i] < 225) return false;
    return true;
  };
  let top = delta.top, bottom = delta.bottom + 1;
  while (top > 0 && !gap(top - 1)) top--;
  while (bottom < height && !gap(bottom)) bottom++;
  const clipped = top < height * 0.18 || bottom === height;
  // A 3:4 cover in a column occupying 47% of the display is ~160px tall.
  if (top < height * 0.16 || bottom - top > 167 || bottom - top < (clipped ? 70 : 153)) return;
  const [activeLeft, activeRight, stillLeft, stillRight] = left === 3 ? [8, 121, 134, 247] : [134, 247, 8, 121];
  for (const { data } of [a, b]) {
    let anchors = 0;
    for (let y = top + 4; y < bottom - 4; y++) {
      const pixel = (x: number) => data[3 * (y * width + x)];
      const rails = [pixel(2), pixel(128), pixel(253)];
      if (Math.min(...rails) < 225 || Math.max(...rails) - Math.min(...rails) > 4) return;
      // Pale static covers can have white margins. Look up to 10% inward
      // on each side of that cover only. Keep the moving edges fixed.
      const edgeVisible = (edge: number, direction: 1 | -1) => {
        for (let i = 0; i < 12; i++) if (pixel(edge + direction * i) < 222) return true;
        return false;
      };
      if (pixel(activeLeft) < 222 && pixel(activeRight) < 222 &&
          edgeVisible(stillLeft, 1) && edgeVisible(stillRight, -1)) anchors++;
    }
    if (anchors < (bottom - top) * 0.2) return;
  }
  // Include the interpolation fringe without admitting either gutter.
  return { left: left / width, right: right / width,
    top: (top - 1) / height, bottom: Math.min(bottom + 1, height) / height };
}

export function visualSample(view: View, current: Raster, previous?: VisualSample): VisualSample {
  // A partial row at the system/app boundary still contains app pixels.
  const inset = view.visualStatusBarHeight ?? 0;
  const firstRow = Math.floor(inset * current.height / view.height);
  const identity = JSON.stringify([view.app, view.window, view.windowIdentity,
    view.width, view.height, view.rotation, current.width, current.height, inset]);
  let motion: Area | undefined;
  if (previous?.identity === identity) {
    const delta = changes(previous, current.data, firstRow);
    if (!delta) return previous;
    // Changing columns or any other outside change invalidates the mask.
    // A new mask must never authorize an action from the old observation.
    if (!previous.motion) motion = videoCard(view, previous, current, delta);
  }
  const fingerprint = createHash('sha256').update(identity).update(JSON.stringify(motion ?? null))
    .update(current.data.subarray(firstRow * current.width * 3)).digest('hex');
  return { ...current, identity, fingerprint, motion };
}
