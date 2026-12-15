import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';
import { createWorker, OEM, PSM } from 'tesseract.js';
import type { ScreenTextLine } from './screen-text.js';
import type { OcrFrame } from './screen-text-pool.js';

const worker = await createWorker(['eng', 'chi_sim', 'chi_tra'], OEM.LSTM_ONLY, {
  langPath: fileURLToPath(new URL('./screen-text-data/', import.meta.url)),
  cacheMethod: 'none',
});
await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO });

// Only retain the most recent result, never the source pixels. The parent
// still checks a fresh device observation before acting on any OCR result.
let last: { key: string; lines: ScreenTextLine[] } | undefined;
async function recognize({ image, width, height }: OcrFrame) {
  const key = width + 'x' + height + ':' + createHash('sha256').update(image).digest('hex');
  if (last?.key === key) return last.lines;
  const lines: ScreenTextLine[] = [];
  const { data } = await worker.recognize(Buffer.from(image), {}, { text: false, blocks: true });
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
  last = { key, lines };
  return lines;
}

parentPort!.on('message', (frame: OcrFrame) => {
  void recognize(frame).then(lines => parentPort!.postMessage(lines), () => parentPort!.postMessage(null));
});
