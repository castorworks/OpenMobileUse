import sharp from 'sharp';

// WeChat's portrait video grid, normalized to a 540px wide viewport.
// Authenticate the query and selected tab separately before using this layout.
const width = 540, cover = 338, column = 252;
type Card = { pixels: Buffer; title: Buffer };
export type VideoRow = [Card, Card];

export async function videoRows(png: Buffer, first: boolean) {
  const { data, info } = await sharp(png).resize({ width }).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true });
  if (info.height < 950 || info.height > 1275) return [];
  const pixel = (x: number, y: number) => data[(y * width + x) * 3];
  // Find the horizontal gutters from the actual pixels. Reject the loading
  // skeleton, detail pages, modals and wrong column layouts.
  const starts: number[] = [];
  let gap = 0;
  for (let y = Math.round(info.height * 0.165); y < info.height; y++) {
    const gray = pixel(0, y);
    let flat = gray >= 225 && gray <= 245;
    for (let x = 0; flat && x < width; x++)
      if (Math.abs(pixel(x, y) - gray) > 3) flat = false;
    if (flat) gap++;
    else {
      if (gap >= 5 && gap <= 16) starts.push(y);
      gap = 0;
    }
  }
  const top = starts[0];
  if (!top || top > info.height * 0.36) return [];
  if (first) {
    // At the beginning the white filter strip precedes the first gutter.
    // A pinned header over a partially scrolled list is not a first page.
    if (top < info.height * 0.21 || pixel(0, top - 24) < 250 || pixel(270, top - 24) < 250) return [];
  }
  const rows: VideoRow[] = [];
  const sheet = sharp(data, { raw: { width, height: info.height, channels: 3 } });
  for (const [index, start] of starts.entries()) {
    if (index && Math.abs(start - starts[index - 1] - 471) > 10) return [];
    if (start + cover + 38 > info.height) break;
    const height = Math.min(458, info.height - start);
    for (let y = start + 6; y < start + height - 4; y += 3) {
      const edge = pixel(0, y);
      if (edge < 225 || edge > 245 || [269, 539].some(x => Math.abs(pixel(x, y) - edge) > 4)) return [];
    }
    const row: Card[] = [];
    for (const left of [11, 276]) {
      const title = await sheet.clone().extract({ left, top: start + cover + 5, width: column, height: 33 })
        .greyscale().raw().toBuffer();
      let ink = 0, white = 0;
      for (const p of title) {
        if (p < 165) ink++;
        if (p > 245) white++;
      }
      if (ink < 45 || white < title.length * 0.5) return [];
      const pixels = await sheet.clone().extract({ left, top: start + 1, width: column, height: height - 1 })
        .png().toBuffer();
      row.push({ pixels, title });
    }
    rows.push([row[0], row[1]]);
  }
  return rows;
}

// The first line of the caption is static even when the cover plays.
// Permit subpixel resampling and a small rounding error at the gutter.
function sameTitle(a: Card, b: Card) {
  for (let offset = -3; offset <= 3; offset++) {
    let overlap = 0, ink = 0;
    for (let i = 3 * column; i < a.title.length - 3 * column; i++) {
      const x = Math.max(0, 220 - a.title[i]);
      const y = Math.max(0, 220 - b.title[i + offset * column]);
      overlap += Math.min(x, y);
      ink += Math.max(x, y);
    }
    if (ink && overlap / ink > 0.65) return true;
  }
  return false;
}

export function appendVideoRows(known: VideoRow[], visible: VideoRow[]) {
  if (!visible.length) return false;
  const last = known.at(-1);
  const fresh = visible.slice(last ? 1 : 0);
  if (last && (!sameTitle(last[0], visible[0][0]) || !sameTitle(last[1], visible[0][1]))) return false;
  const seen = known.flat();
  for (const card of fresh.flat()) {
    if (seen.some(c => sameTitle(c, card))) return false;
    seen.push(card);
  }
  // Replace a clipped last row with its full-height observation.
  if (last) known[known.length - 1] = visible[0];
  known.push(...fresh);
  return fresh.length > 0;
}

export async function videoContactSheet(rows: VideoRow[], count: number) {
  const cards = rows.flat().slice(0, count);
  if (!count || cards.length !== count) throw Error('FINDINGS_INCOMPLETE');
  const height = Math.ceil(count / 2) * 470;
  return sharp({ create: { width, height, channels: 3, background: '#eeeeee' } })
    .composite(cards.map((card, index) => ({
      input: card.pixels, left: index % 2 ? 276 : 11, top: Math.floor(index / 2) * 470,
    }))).png().toBuffer();
}
