import sharp from 'sharp';

// Page segmentation often combines several controls in one line or drops
// reversed lettering. Find flat, button-sized surfaces on a small colour grid.
type Region = { left: number; top: number; width: number; height: number; white: boolean };
export async function labelRegions(image: Buffer) {
  const { data, info: { width, height } } = await sharp(image).removeAlpha().toColourspace('srgb')
    .resize({ width: 200, withoutEnlargement: true, kernel: 'nearest' }).raw().toBuffer({ resolveWithObject: true });
  const seen = new Uint8Array(width * height);
  const stack = new Int32Array(seen.length);
  const regions: Region[] = [];
  for (let start = 0; start < seen.length; start++) {
    if (seen[start]) continue;
    const r = data[start * 3], g = data[start * 3 + 1], b = data[start * 3 + 2];
    const white = Math.min(r, g, b) >= 249;
    if (!white && Math.max(r, g, b) - Math.min(r, g, b) < 60) continue;
    let size = 0, count = 0, left = width, top = height, right = 0, bottom = 0;
    function visit(i: number) {
      if (seen[i] || Math.abs(data[3 * i] - r) > 6 || Math.abs(data[3 * i + 1] - g) > 6 ||
          Math.abs(data[3 * i + 2] - b) > 6) return;
      seen[i] = 1;
      stack[size++] = i;
    }
    visit(start);
    while (size) {
      const i = stack[--size], x = i % width, y = Math.floor(i / width);
      count++;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x) visit(i - 1);
      if (x + 1 < width) visit(i + 1);
      if (y) visit(i - width);
      if (y + 1 < height) visit(i + width);
    }
    const w = right - left + 1, h = bottom - top + 1;
    if (w < width * .10 || w > width * .9 || h < width * .04 || h > width * .15 ||
        w < 1.3 * h || count < .58 * w * h) continue;
    regions.push({ left: left / width, top: top / height, width: w / width, height: h / height, white });
  }
  // A white editor adjoining a coloured action is worth checking as well.
  const buttons = regions.filter(r => !r.white);
  return regions.filter(r => !r.white || buttons.some(b =>
    Math.abs(b.top + b.height / 2 - r.top - r.height / 2) < r.height / 3)).slice(0, 5);
}

// Isolate light or dark glyphs on the coloured surface. Exclude the rounded
// border, then read the line at its original resolution.
export async function labelImage(image: Buffer, size: { width: number; height: number }, box: Region) {
  const left = Math.round(box.left * size.width), top = Math.round(box.top * size.height);
  const width = Math.min(Math.round(box.width * size.width), size.width - left);
  const height = Math.min(Math.round(box.height * size.height), size.height - top);
  const pixels = await sharp(image).removeAlpha().toColourspace('srgb').extract({ left, top, width, height }).raw().toBuffer();
  const mask = Buffer.alloc(width * height, 255);
  let ink = 0;
  const margin = Math.round(height * .12);
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const i = y * width + x;
      const r = pixels[i * 3], g = pixels[i * 3 + 1], b = pixels[i * 3 + 2];
      if (Math.max(r, g, b) < 135 || (!box.white && Math.min(r, g, b) > 180)) {
        mask[i] = 0;
        ink++;
      }
    }
  }
  if (ink < mask.length * .005 || ink > mask.length * .35) return;
  return sharp(mask, { raw: { width, height, channels: 1 } }).png().toBuffer();
}
