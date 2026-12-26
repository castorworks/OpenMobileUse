import sharp from 'sharp';
import type { Point, StepDevice, View } from '../../devices/types.js';
import { ActionExecutor } from '../../execution/executor.js';
import { observationImage, sameVerifiedVisualWindow, screenshotSize } from '../capture.js';
import { recognizeScreenText, type ScreenTextRecognizer } from './text.js';

// Public visitor feed only. A changed timeline cannot authorize a tap on
// its contents. Require the complete fixed tab strip with the expected
// neighbourhood and an independently identified centre tab.
function visitorFeed(v: View) {
  return v.app === 'com.sina.weibo' && /^(?:com\.sina\.weibo)?\.VisitorMainTabActivity$/.test(v.window) &&
    v.rotation === 0 && !v.visualMotion && v.height > 1.6 * v.width;
}

async function strip(device: StepDevice, view: View) {
  const image = await observationImage(device, view);
  const { width, height } = screenshotSize(image, view);
  const bandHeight = Math.round(width * .10);
  const top = height - bandHeight;
  const pixels = await sharp(image).extract({ left: 0, top, width, height: bandHeight })
    .removeAlpha().toColourspace('srgb').raw().toBuffer();
  return { width, height, bandHeight, top, pixels };
}

type Strip = Awaited<ReturnType<typeof strip>>;

async function identify(frame: Strip, signal: AbortSignal, recognize: ScreenTextRecognizer) {
  const { width, bandHeight, top, pixels, height } = frame;
  const labelHeight = Math.round(width * 58 / 1080);
  // Read actual labels in their cells; never infer a target from the number
  // of tabs, a guessed icon or the precomputed location alone.
  const cell = async (index: number) => {
    signal.throwIfAborted();
    const cropWidth = Math.round(width * 140 / 1080);
    const left = Math.round((index + .5) * width / 5 - cropWidth / 2);
    const area = { left, top: bandHeight - labelHeight, width: cropWidth, height: labelHeight };
    const crop = await sharp(pixels, { raw: { width, height: bandHeight, channels: 3 } })
      .extract(area).resize({ width: 140 }).greyscale().png().toBuffer({ resolveWithObject: true });
    const [line, other] = await recognize(crop.data, { width: crop.info.width, height: crop.info.height, singleLine: true }, signal);
    signal.throwIfAborted();
    if (!line || other || line.confidence < .8 || line.confidence > 1 || !Number.isFinite(line.confidence) ||
        !(line.x > .22 && line.x < .78 && line.y > .12 && line.y < .88)) return;
    return { label: line.text.normalize('NFKC').replace(/\s+/g, ''),
      x: (left + line.x * cropWidth) / width, y: (area.top + top + line.y * labelHeight) / height };
  };
  const centre = await cell(2);
  if (!centre || !/^(发现|發現)$/.test(centre.label)) return;
  const left = await cell(1), right = await cell(3);
  if (!left || !right || !/^(视频|視頻|視訊)$/.test(left.label) || right.label !== '消息' ||
      Math.abs(left.y - centre.y) > .005 || Math.abs(right.y - centre.y) > .005) return;
  return centre;
}

export async function visitorDiscovery(device: StepDevice, first: View, second: View, signal: AbortSignal,
  recognize: ScreenTextRecognizer = recognizeScreenText) {
  if (!visitorFeed(first) || !sameVerifiedVisualWindow(first, second)) return;
  const [a, b] = await Promise.all([strip(device, first), strip(device, second)]);
  if (!a.pixels.equals(b.pixels)) return;
  const hit = await identify(a, signal, recognize);
  if (!hit) return;
  const repeated = await identify(b, signal, recognize);
  if (!repeated || repeated.x !== hit.x || repeated.y !== hit.y || repeated.label !== hit.label) return;
  const point: Point = { x: hit.x, y: hit.y };
  let used = false;
  return {
    text: hit.label, ...point,
    async tap(identity: string, validate: (view: View) => void, bounded: AbortSignal) {
      if (used) throw Error('STALE_OBSERVATION');
      used = true;
      await new ActionExecutor(device, identity, bounded).tapWhen(async fresh => {
        validate(fresh);
        if (!sameVerifiedVisualWindow(second, fresh) || !(await strip(device, fresh)).pixels.equals(b.pixels))
          throw Error('STALE_OBSERVATION');
        return point;
      });
    },
  };
}
