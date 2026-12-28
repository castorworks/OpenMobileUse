import { swipePreview, swipePreviewChanged } from '../../perception/image/matching.js';
import { createHash } from 'node:crypto';
import { swipeObservation, sameSwipeObservation, type View } from '../../execution/step-model.js';
import type { inspectFrame } from './perception.js';

type Screen = {
  native: ReturnType<typeof swipeObservation>; text: string; pixels?: Buffer;
  app: string; window: string; dynamicRead: boolean; interactive: boolean;
};
const maxCycle = 8;

// Dispatch failures and acknowledged actions on an unchanged screen are distinct
// signals. A new route can earn a retry after a failed dispatch.
export class ConversationProgress {
  private previous?: Screen;
  private pendingChange = false;
  private unchanged = 0;
  private idleDecisions = 0;
  private unavailableTools = 0;
  private newRoute = false;
  private path: { page: string; move: string }[] = [];
  private cycle?: { page: string; repeated: boolean; exhausted: boolean };

  moved(action: string, target?: unknown) {
    const page = this.previous;
    if (!page) return;
    const move = createHash('sha256').update(JSON.stringify([page.text, action, target])).digest('hex');
    this.path.push({ page: page.native.state, move });
    if (this.path.length > maxCycle * 4) this.path.shift();
    this.cycle = undefined;
    for (let n = 2; n <= maxCycle && n * 2 <= this.path.length; n++) {
      const suffix = this.path.slice(-n);
      // The unchanged-screen guard owns single-page retries. The pixels of a
      // video feed can change even when two controls alternate indefinitely.
      if (new Set(suffix.map(v => v.page)).size < 2) continue;
      const same = (offset: number) => suffix.every((v, i) => {
        const previous = this.path.at(i - n * offset);
        return v.page === previous?.page && v.move === previous.move;
      });
      if (!same(2)) continue;
      this.cycle = { page: suffix[0].page, repeated: same(3), exhausted: same(3) && same(4) };
      break;
    }
  }

  get repeating() { return !!this.cycle; }
  get exhausted() { return !!this.cycle?.exhausted; }

  // Measure the absence of actions or verified findings independently of
  // screenshot churn. Keep the existing six-failure and twelve-wait limits
  // even when the planner alternates rejected calls with successful waits.
  get stalled() {
    return !this.newRoute && (this.unavailableTools >= 6 || this.idleDecisions >= 12);
  }

  get recoveryHint() {
    if (this.unavailableTools >= 2 || this.idleDecisions >= 4)
      return 'No recent action or new verified finding. Use a different route with currently offered tools. ' +
        'Only finish with evidence of the requested result. If no route is available, report the blocker with stop_task.';
  }

  private resetIdle() {
    this.idleDecisions = 0;
    this.unavailableTools = 0;
    this.newRoute = false;
  }

  looped(identity: string, view: View) {
    return this.cycle?.repeated && this.cycle.page === swipeObservation(identity, view).state;
  }

  async observe(
    identity: string, view: View, { frame, ocrImage, screenText, dynamicRead, matched }: Awaited<ReturnType<typeof inspectFrame>>,
    preview?: (image?: Buffer) => Promise<Buffer | void>,
  ) {
    const displayed = await preview?.(frame ?? ocrImage);
    // Compare evidence already collected for the model or workbench. A preview
    // alone is never evidence for authorizing a gesture or verifying success.
    const image = frame ?? ocrImage ?? (Buffer.isBuffer(displayed) ? displayed : undefined);
    const native = swipeObservation(identity, view);
    // During autoplay the native signature already includes all stable pixels.
    // Video frames and their OCR subtitles cannot prove that the list moved.
    const sameNative = this.previous && sameSwipeObservation(this.previous.native, native);
    // Alternate OCR, locator and native reads are not page changes. Compare
    // the last available evidence from the same channel on this page.
    const text = !view.visualMotion && screenText.size
      ? JSON.stringify([...screenText.values()].map(line => line.text))
      : (sameNative && this.previous?.text) || '';
    const samePage = sameNative && (!this.previous?.text || this.previous.text === text);
    const pixels = view.visualMotion && samePage ? this.previous?.pixels :
      frame ? await swipePreview(frame) : image ? await swipePreview(image).catch(() => undefined) : undefined;
    const changed = !samePage || !!(pixels && this.previous?.pixels && swipePreviewChanged(this.previous.pixels, pixels));
    if (changed) {
      this.unchanged = 0;
    } else if (this.pendingChange) {
      this.unchanged++;
    }
    this.pendingChange = false;
    const interactive = !!(dynamicRead && matched?.size) || view.controls.some(c => c.enabled && !c.secret &&
      (c.editable || c.clickable || c.navigation || /Button|Switch|CheckBox/i.test(c.role)));
    if (this.previous && (view.app !== this.previous.app || view.window !== this.previous.window)) this.resetIdle();
    // Give a late editor or newly stable page one decision at the limit.
    // Flickering controls do not replenish the budget.
    this.newRoute = !!this.previous && ((!this.previous.interactive && interactive) ||
      (this.previous.dynamicRead && !dynamicRead));
    // Desktop throttles preview reads. A skipped frame is not a page change.
    this.previous = { native, text, pixels: pixels ?? (samePage ? this.previous?.pixels : undefined),
      app: view.app, window: view.window, dynamicRead, interactive };
    return { native, pixels, changed, unchanged: this.unchanged };
  }

  advanced() {
    this.resetIdle();
    this.unchanged = 0;
    this.cycle = undefined;
    this.path = [];
  }

  afterDecision(name: string, outcome: string) {
    // A dispatch grants room to verify its effect. It never proves success:
    // the existing unchanged-screen and repeated-navigation guards still apply.
    if (outcome === 'dispatched' && name !== 'wait') this.resetIdle();
    else if (outcome !== 'observed' || !['save_item', 'save_finding'].includes(name)) {
      this.idleDecisions++;
      if (outcome === 'TOOL_UNAVAILABLE') this.unavailableTools++;
    }
    // Repeatedly switching inspection tools must not consume the entire turn.
    this.pendingChange = (outcome === 'dispatched' && name !== 'verified_search' && name !== 'pause_video_center') ||
      (outcome === 'observed' && ['locate', 'inspect_screen', 'read_screen_text'].includes(name));
  }
}
