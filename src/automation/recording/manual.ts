import { setTimeout as sleep } from 'node:timers/promises';
import type { Point, StepDevice, View } from '../../devices/types.js';
import { containsPoint, isAppIdentifier, isScreenContainer, pointInView, uniqueSelector } from '../../execution/selectors.js';
import { reason } from '../../execution/observation.js';
import { imageFrame, imageTarget } from '../../perception/image/matching.js';
import { readScreenText, type ScreenTextLine } from '../../perception/ocr/text.js';
import { recordStep, type RecordedStep } from './step.js';

// Resolve the action before dispatch. A point on the destination page would
// identify an entirely different control. The original gesture is sent once.
export function nativeTapTarget(view: View, point: Point) {
  const at = pointInView(view, point);
  const hits = view.controls.filter(c => !isScreenContainer(view, c) && containsPoint(c.bounds, at))
    .sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height);
  if (hits.some(c => c.secret)) return recordStep(view, { action: 'tap', ...point });
  for (const node of hits) {
    if (!node.enabled || (!node.editable && !node.clickable && !node.labels.length &&
        !(node.id && /Button|Image|Icon|Switch|Toggle|Checkbox|Cell/i.test(node.role)))) continue;
    const selector = uniqueSelector(view, node);
    if (selector) return recordStep(view, { action: 'tap', ...selector }, node);
  }
}

export async function visualTapTarget(png: Buffer, point: Point, targets: ScreenTextLine[]) {
  const nearby = targets.filter(t => t.confidence >= 0.75 && Math.hypot(t.x - point.x, t.y - point.y) < 0.035);
  if (nearby.length === 1) return { action: 'tapScreenText', text: nearby[0].text };
  return { action: 'tapImage', label: 'Icon', anchor: await imageTarget(png, point) };
}

export async function describeTap(device: StepDevice, identity: string, view: View, point: Point, signal: AbortSignal) {
  const native = nativeTapTarget(view, point);
  if (native) return native;
  try {
    const png = await imageFrame(device, identity, view, signal);
    const { targets } = await readScreenText(device, identity, view, signal, png, undefined, { allowUnavailable: true });
    return recordStep(view, await visualTapTarget(png, point, targets));
  } catch (error) {
    signal.throwIfAborted();
    if (reason(error) === 'STALE_OBSERVATION') throw error;
    return recordStep(view, { action: 'tap', ...point });
  }
}

const launcher = /(?:^|\.)launcher\d*$|^com\.(?:apple\.springboard|ohos\.sceneboard)|^com\.miui\.home$/i;

export async function resolveLaunch(device: StepDevice, step: RecordedStep, signal: AbortSignal) {
  if (!launcher.test(step.inApp) || !['tap', 'tapImage', 'tapScreenText'].includes(step.action)) return;
  // Folders and home-screen widgets may leave the launcher in foreground.
  // Only promote a tap when a new foreground package has actually settled.
  let last = '';
  try {
    for (let i = 0; i < 5; i++) {
      if (i) await sleep(160, undefined, { signal });
      const app = await device.foregroundApp();
      if (app === last && isAppIdentifier(app) && !launcher.test(app) &&
          !/\.(systemui|permissioncontroller)$/i.test(app)) return { action: 'launchApp', app };
      last = app;
    }
  } catch {
    // An optional post-action read must not cause an already sent tap to be retried.
    signal.throwIfAborted();
  }
}
