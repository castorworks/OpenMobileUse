import sharp from 'sharp';
import type { Point } from '../../devices/types.js';

const width = 360;
type Shape = { x: number; y: number; size: number; pixels: number[] };

// Extract compact closed contours at a common resolution. Only the inner
// samples travel with a glyph, since its surrounding surface can change.
async function shapes(image: Buffer, button: Point) {
  const { data, info } = await sharp(image, { limitInputPixels: 32_000_000 })
    .resize(width, 1440, { fit: 'inside' }).flatten().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const height = info.height, editor = Math.round(button.y * height);
  if (info.width !== width || height < 180) return;
  const edge = new Uint8Array(width * height);
  const contrast = (a: number, b: number) => Math.max(Math.abs(data[a * 3] - data[b * 3]),
    Math.abs(data[a * 3 + 1] - data[b * 3 + 1]), Math.abs(data[a * 3 + 2] - data[b * 3 + 2]));
  for (let y = 2; y < Math.min(editor + 28, height - 2); y++) {
    for (let x = 2; x < width - 2; x++) {
      const i = y * width + x;
      if (contrast(i - 1, i + 1) > 32 || contrast(i - width, i + width) > 32) edge[i] = 1;
    }
  }
  const items: Shape[] = [];
  for (let start = 0; start < edge.length; start++) {
    if (!edge[start]) continue;
    const queue = [start];
    edge[start] = 0;
    let left = width, right = 0, top = height, bottom = 0;
    for (const i of queue) {
      const x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let dy = -width; dy <= width; dy += width) {
        for (let j = i + dy - 1; j <= i + dy + 1; j++) {
          if (edge[j]) { edge[j] = 0; queue.push(j); }
        }
      }
    }
    if (right - left > 44 || bottom - top > 44 || right - left < 10) continue;
    // A blinking caret can touch the draft and join its contour.
    if (Math.abs((top + bottom) / 2 - editor) <= 8) {
      const columns = new Map<number, number>();
      for (const i of queue) columns.set(i % width, 1 + (columns.get(i % width) ?? 0));
      const line = right;
      while ((columns.get(right) ?? 0) > .88 * (bottom - top + 1)) right--;
      if (right < line && line - right <= 5) {
        const ys = queue.filter(i => i % width <= right).map(i => Math.floor(i / width));
        top = Math.min(...ys); bottom = Math.max(...ys);
        right++; // Preserve the edge shared with the caret.
      } else right = line;
    }
    const w = right - left, h = bottom - top;
    if (w < 10 || h < 10 || Math.abs(w - h) > .22 * Math.max(w, h)) continue;
    const x = (left + right) / 2, y = (top + bottom) / 2;
    const pixels: number[] = [];
    for (let v = -5; v <= 5; v++) for (let u = -5; u <= 5; u++) {
      if (u * u + v * v > 25) continue;
      const a = x + u * w / 13, b = y + v * h / 13;
      const i = 3 * (Math.floor(b) * width + Math.floor(a));
      const dx = a % 1, dy = b % 1;
      const line = (j: number) => data[j] * (1 - dx) + data[j + 3] * dx;
      const read = (j: number) => line(j) * (1 - dy) + line(j + width * 3) * dy;
      for (let j = i; j < i + 3; j++) pixels.push((4 * read(j) + read(j - 3) + read(j + 3) +
        read(j - width * 3) + read(j + width * 3)) / 8);
    }
    // Ignore blank tiles and outlines with no identifying inner detail.
    if (pixels.some((value, i) => Math.abs(value - pixels[i % 3]) > 45))
      items.push({ x, y, size: Math.max(w, h), pixels });
  }
  return { items, editor, height };
}

function similar(a: Shape, b: Shape) {
  if (Math.max(a.size, b.size) > 1.7 * Math.min(a.size, b.size)) return false;
  let error = 0;
  for (let i = 0; i < a.pixels.length; i++) error += (a.pixels[i] - b.pixels[i]) ** 2;
  return error / a.pixels.length < 30 ** 2;
}

// A matching graphic must disappear from the draft and increase the count
// in the result area by one. The next read can shift the entire list.
export async function graphicEcho(before: Buffer, after: Buffer, stable: Buffer, button: Point) {
  try {
    const [prior, first, last] = await Promise.all([before, after, stable].map(img => shapes(img, button)));
    if (!prior || !first || !last || Math.abs(first.height - prior.height) > 2 ||
        Math.abs(last.height - prior.height) > 2) return false;
    const { editor } = prior;
    const draft = (s: Shape) => Math.abs(s.y - editor) <= 8 && Math.abs(s.x - button.x * width) > 42;
    const candidates = prior.items.filter(s => draft(s) &&
      ![...first.items, ...last.items].some(t => Math.abs(t.y - editor) <= 8 && similar(s, t)));
    if (candidates.length !== 1) return false;
    const symbol = candidates[0];
    const rows = (items: Shape[], reference: Shape) => items.filter(s =>
      s.y < editor - 22 && s.y > prior.height * .08 && similar(reference, s)).sort((a, b) => b.y - a.y);
    const old = rows(prior.items, symbol), current = rows(first.items, symbol);
    const [added] = current;
    if (!added || current.length !== old.length + 1 || editor - added.y > width * .5 ||
        Math.abs(added.x - symbol.x) < 12 || old.some((s, i) => Math.abs(s.x - current[i + 1].x) > 5) ||
        (old.length && !old.some(s => Math.abs(s.x - added.x) <= 5))) return false;
    const confirmed = rows(last.items, added);
    if (!confirmed.length || confirmed.length > current.length) return false;
    const shift = confirmed[0].y - added.y;
    if (Math.abs(shift) > prior.height * .14) return false;
    return current.every((s, i) => {
      const match = confirmed[i];
      if (!match) return i > 0 && shift < 0 && s.y + shift - s.size / 2 < prior.height * .1;
      return Math.abs(match.x - s.x) <= 5 && Math.abs(match.y - s.y - shift) <= 5;
    });
  } catch {
    return false;
  }
}
