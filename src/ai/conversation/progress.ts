import { swipePreview, swipePreviewChanged } from '../../perception/image/matching.js';
import { swipeObservation, sameSwipeObservation, type Point, type View } from '../../execution/step-model.js';
import type { screenControls, inspectFrame } from './perception.js';

type Screen = { native: ReturnType<typeof swipeObservation>; text: string; pixels?: Buffer };
const stallLimit = 5;

// Dispatch failures and acknowledged actions on an unchanged screen are distinct
// signals. A new route can earn a retry after a failed dispatch.
export class ConversationProgress {
  private previous?: Screen;
  private pendingChange = false;
  private unchanged = 0;
  private stalls = 0;
  private routesAtLimit?: Set<string>;

  async observe(
    identity: string, view: View, { frame, ocrImage, screenText }: Awaited<ReturnType<typeof inspectFrame>>,
    preview?: (image?: Buffer) => Promise<Buffer | void>,
  ) {
    const displayed = await preview?.(frame ?? ocrImage);
    // Compare evidence already collected for the model or workbench. A preview
    // alone is never evidence for authorizing a gesture or verifying success.
    const image = frame ?? ocrImage ?? (Buffer.isBuffer(displayed) ? displayed : undefined);
    const pixels = frame ? await swipePreview(frame) :
      image ? await swipePreview(image).catch(() => undefined) : undefined;
    const native = swipeObservation(identity, view);
    const text = JSON.stringify([...screenText.values()].map(line => line.text));
    const samePage = this.previous && sameSwipeObservation(this.previous.native, native) &&
      this.previous.text === text;
    if (!samePage || (pixels && swipePreviewChanged(this.previous?.pixels, pixels))) {
      this.unchanged = 0;
    } else if (this.pendingChange) {
      this.unchanged++;
    }
    this.pendingChange = false;
    // Desktop throttles preview reads. A skipped frame is not a page change.
    this.previous = { native, text, pixels: pixels ?? (samePage ? this.previous?.pixels : undefined) };
    return { native, pixels, unchanged: this.unchanged };
  }

  plan(lastDecision: boolean, recovering: boolean, routes: () => Set<string>, blockedBy?: string) {
    const previous = this.routesAtLimit;
    const retry = this.stalls === stallLimit &&
      (recovering || (previous && [...routes()].some(route => !previous.has(route))));
    const stuck = this.unchanged >= stallLimit;
    return {
      wrappingUp: lastDecision || stuck || (this.stalls >= stallLimit && !retry),
      stopReason: blockedBy ?? (stuck ? 'NO_PROGRESS' : 'DECISION_BUDGET'),
    };
  }

  advanced() {
    this.stalls = 0;
    this.routesAtLimit = undefined;
  }

  stalled() {
    return ++this.stalls >= stallLimit;
  }

  afterDecision(name: string, outcome: string, blocked: boolean, routes: () => Set<string>) {
    // Count waits too. Leave dedicated readbacks and failed-action retries alone.
    this.pendingChange = outcome === 'dispatched' && name !== 'verified_search' && name !== 'pause_video_center';
    if (outcome === 'dispatched' && name !== 'wait') this.advanced();
    else if (blocked) this.stalled();
    this.routesAtLimit = this.stalls === stallLimit ? routes() : undefined;
  }
}

// Ref numbers, moving pixels and coordinates change even when the available routes don't.
export function availableRoutes(
  view: View, { targets, controls }: ReturnType<typeof screenControls>,
  { screenText, frame }: Awaited<ReturnType<typeof inspectFrame>>, centers: Point[], tryAlternative: boolean,
) {
  return new Set([
    JSON.stringify([view.app, view.windowIdentity ?? view.window]),
    ...controls.filter(c => c.enabled).map(c => JSON.stringify([targets.get(c.ref)!.selector, c.label])),
    ...[...screenText.values()].map(line => 'text:' + line.text),
    ...centers.map(p => 'icon:' + p.x + ',' + p.y),
    ...(frame && !tryAlternative ? ['tap_visual'] : []),
  ]);
}
