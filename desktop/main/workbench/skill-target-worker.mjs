import { parentPort } from 'node:worker_threads';
import { visualTapTarget } from '../../../dist/automation/recording/manual.js';
import { recognizeScreenText, uniqueTextTargets } from '../../../dist/perception/ocr/text.js';

// Only inspect the picture frozen at pointer-down. This worker has no
// device connection and cannot issue or replay an action.
async function identify({ bytes, width, height, point, ocr }) {
  const png = Buffer.from(bytes);
  const lines = ocr ? await recognizeScreenText(png, { width, height }, AbortSignal.timeout(3000)).catch(() => []) : [];
  return visualTapTarget(png, point, uniqueTextTargets(lines));
}

parentPort.on('message', input => {
  void identify(input).then(step => parentPort.postMessage(step), () => parentPort.postMessage(null));
});
