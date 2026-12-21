import { createHash } from 'node:crypto';
import { ocrData } from '../../paths.js';
import { parentPort } from 'node:worker_threads';
import { createWorker, OEM, PSM } from 'tesseract.js';
import type { ScreenTextLine } from './text.js';
import type { OcrFrame } from './pool.js';
import { labelImage, labelRegions } from './regions.js';

const worker = await createWorker(['eng', 'chi_sim', 'chi_tra'], OEM.LSTM_ONLY, {
  langPath: ocrData,
  cacheMethod: 'none',
});
await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });

// Only retain the most recent result, never the source pixels. The parent
// still checks a fresh device observation before acting on any OCR result.
let last: { key: string; lines: ScreenTextLine[] } | undefined;
async function recognize({ image, width, height, singleLine }: OcrFrame) {
  const key = (singleLine ? 'line:' : '') + width + 'x' + height + ':' + createHash('sha256').update(image).digest('hex');
  if (last?.key === key) return last.lines;
  const lines: ScreenTextLine[] = [];
  const png = Buffer.from(image);
  const { data } = await worker.recognize(png, {}, { text: false, blocks: true });
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const { text, confidence, bbox } of paragraph.lines) {
        lines.push({
          text: text.trim(),
          confidence: confidence / 100,
          x: (bbox.x0 + bbox.x1) / (2 * width),
          y: (bbox.y0 + bbox.y1) / (2 * height),
        });
      }
    }
  }
  // A page can have perfectly readable headings while missing every
  // button. Bound the extra work to a few regions on the very same PNG.
  const boxes = await labelRegions(png);
  if (boxes.length || (singleLine && !lines.length)) {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    try {
      // Page segmentation can discard a short, isolated tab entirely.
      // Only retry a caller-verified one-line crop with no detected text.
      if (singleLine && !lines.length) {
        const { data } = await worker.recognize(png);
        if (data.confidence >= 85 && data.text.trim())
          lines.push({ text: data.text.trim(), confidence: data.confidence / 100, x: .5, y: .5 });
      }
      for (const box of boxes) {
        const inside = (l: ScreenTextLine) => l.x > box.left && l.x < box.left + box.width &&
          l.y > box.top && l.y < box.top + box.height;
        if (lines.some(l => inside(l) && l.confidence >= .85 && /[\p{L}\p{N}]/u.test(l.text))) continue;
        const crop = await labelImage(png, { width, height }, box);
        if (!crop) continue;
        const { data } = await worker.recognize(crop);
        const text = data.text.trim().replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
        if (data.confidence < 85 || !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text)) continue;
        for (let i = lines.length - 1; i >= 0; i--) if (inside(lines[i])) lines.splice(i, 1);
        lines.push({ text, confidence: data.confidence / 100,
          x: box.left + box.width / 2, y: box.top + box.height / 2 });
      }
    } finally {
      await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
    }
    lines.sort((a, b) => a.y - b.y || a.x - b.x);
  }
  last = { key, lines };
  return lines;
}

parentPort!.on('message', (frame: OcrFrame) => {
  void recognize(frame).then(lines => parentPort!.postMessage(lines), () => parentPort!.postMessage(null));
});
