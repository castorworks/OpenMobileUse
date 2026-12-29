import sharp from 'sharp';
import type { Point } from '../../devices/types.js';
import { pngSize } from '../../perception/capture.js';

const side = 32;

function distance(a: Buffer, b: Buffer, i: number, j = i) {
  return Math.max(Math.abs(a[i] - b[j]), Math.abs(a[i + 1] - b[j + 1]), Math.abs(a[i + 2] - b[j + 2]));
}

// Compare only concentric crops. A settling animation may change the scale
// by up to 1.5x, but may not move the cited centre or replace the graphic.
async function sameScaledShape(a: Buffer, b: Buffer) {
  const crops = (size: number) => Promise.all([a, b].map(patch =>
    sharp(patch, { raw: { width: side, height: side, channels: 3 } })
      .extract({ left: (side - size) / 2, top: (side - size) / 2, width: size, height: size })
      .resize(16, 16).raw().toBuffer()));
  // Compare RGB error to the detail in the two patches. Matching large
  // regions of flat background should not make unrelated symbols pass.
  function error(first: Buffer, second: Buffer) {
    let residual = 0, detail = 0;
    for (let c = 0; c < 3; c++) {
      let x = 0, y = 0;
      for (let i = c; i < first.length; i += 3) {
        x += first[i];
        y += second[i];
        residual += (first[i] - second[i]) ** 2;
        detail += first[i] ** 2 + second[i] ** 2;
      }
      detail -= (x ** 2 + y ** 2) / (first.length / 3);
    }
    return detail > 0 ? residual / detail : Infinity;
  }
  const [left, right] = await crops(24);
  const limit = Math.min(.12, error(left, right) / 2);
  for (const size of [16, 18, 20]) {
    const [smallLeft, smallRight] = await crops(size);
    if (Math.min(error(left, smallRight), error(right, smallLeft)) < limit) return true;
  }
  return false;
}

function freshDetail(prior: Buffer, current: Buffer) {
  // A fresh shape must add contrast in both directions. Uniform fills,
  // disappearing graphics and an unchanged icon on a new background fail.
  const newEdge = (i: number, j: number) =>
    distance(current, current, i, j) >= 32 && distance(prior, prior, i, j) < 16;
  let horizontal = 0, vertical = 0, central = 0;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const i = (y * side + x) * 3;
      if (x && newEdge(i, i - 3)) horizontal++;
      if (y && newEdge(i, i - side * 3)) vertical++;
      if (x >= 8 && x < 24 && y >= 8 && y < 24 && distance(current, prior, i) >= 32) central++;
    }
  }
  return horizontal >= 6 && vertical >= 6 && central >= 16;
}

// Local corroboration only. The caller checks the action, scope and meaning
// of the cited result. No pixels from this check become future tap targets.
export async function changedVisualTarget(before: Buffer, after: Buffer, stable: Buffer, point: Point): Promise<boolean> {
  try {
    const { width, height } = pngSize(after);
    const size = Math.round(Math.min(width, height) / 9);
    const left = Math.round(point.x * (width - 1) - size / 2);
    const top = Math.round(point.y * (height - 1) - size / 2);
    // Require a full crop, clear of system indicators and navigation bars.
    if (!Number.isFinite(left + top) || size < 8 || left < 0 || left + size > width ||
        top < height * .05 || top + size > height * .96) return false;
    const frames = [before, after, stable];
    for (const frame of frames) {
      const dimensions = pngSize(frame);
      if (dimensions.width !== width || dimensions.height !== height) return false;
    }
    const [prior, current, recheck] = await Promise.all(frames.map(frame =>
      sharp(frame, { limitInputPixels: 32_000_000 }).extract({ left, top, width: size, height: size })
        .resize(side, side).toColourspace('srgb').flatten().raw().toBuffer()));

    if (!freshDetail(prior, current) || !freshDetail(prior, recheck)) return false;
    let moving = 0;
    for (let i = 0; i < current.length; i += 3)
      if (distance(current, recheck, i) >= 16 && ++moving > 4) return await sameScaledShape(current, recheck);
    return true;
  } catch {
    return false;
  }
}
