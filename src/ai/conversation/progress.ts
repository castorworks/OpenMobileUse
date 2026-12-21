import { swipePreview, swipePreviewChanged } from '../../perception/image/matching.js';
import { createHash } from 'node:crypto';
import { swipeObservation, sameSwipeObservation, type View } from '../../execution/step-model.js';
import type { inspectFrame } from './perception.js';

type Screen = { native: ReturnType<typeof swipeObservation>; text: string; pixels?: Buffer };
const maxCycle = 8;

// Dispatch failures and acknowledged actions on an unchanged screen are distinct
// signals. A new route can earn a retry after a failed dispatch.
export class ConversationProgress {
  private previous?: Screen;
  private initial?: Screen;
  private pendingChange = false;
  private unchanged = 0;
  private path: { page: string; move: string }[] = [];
  private milestone?: string;
  private cycle?: { page: string; repeated: boolean };

  // Track successful transitions rather than inference attempts. A result
  // saved on a detail page makes the next trip there legitimate. Never keep
  // the page, typed text or model-generated ref numbers in this history.
  stage(progress: unknown) {
    const key = JSON.stringify(progress);
    if (key === this.milestone) return;
    this.milestone = key;
    this.path = [];
    this.cycle = undefined;
  }

  moved(action: string, target?: unknown) {
    const page = this.previous;
    if (!page) return;
    const move = createHash('sha256').update(JSON.stringify([page.text, action, target])).digest('hex');
    this.path.push({ page: page.native.state, move });
    if (this.path.length > maxCycle * 3) this.path.shift();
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
      this.cycle = { page: suffix[0].page, repeated: same(3) };
      break;
    }
  }

  get repeating() { return !!this.cycle; }
  get stillAtStart() {
    const { initial, previous } = this;
    return initial && previous && sameSwipeObservation(initial.native, previous.native) &&
      initial.text === previous.text &&
      !(initial.pixels && previous.pixels && swipePreviewChanged(initial.pixels, previous.pixels));
  }

  looped(identity: string, view: View) {
    return this.cycle?.repeated && this.cycle.page === swipeObservation(identity, view).state;
  }

  async observe(
    identity: string, view: View, { frame, ocrImage, screenText }: Awaited<ReturnType<typeof inspectFrame>>,
    preview?: (image?: Buffer) => Promise<Buffer | void>,
  ) {
    const displayed = await preview?.(frame ?? ocrImage);
    // Compare evidence already collected for the model or workbench. A preview
    // alone is never evidence for authorizing a gesture or verifying success.
    const image = frame ?? ocrImage ?? (Buffer.isBuffer(displayed) ? displayed : undefined);
    const native = swipeObservation(identity, view);
    // During autoplay the native signature already includes all stable pixels.
    // Video frames and their OCR subtitles cannot prove that the list moved.
    const text = view.visualMotion ? '' : JSON.stringify([...screenText.values()].map(line => line.text));
    const samePage = this.previous && sameSwipeObservation(this.previous.native, native) &&
      this.previous.text === text;
    const pixels = view.visualMotion && samePage ? this.previous?.pixels :
      frame ? await swipePreview(frame) : image ? await swipePreview(image).catch(() => undefined) : undefined;
    if (!samePage || (pixels && swipePreviewChanged(this.previous?.pixels, pixels))) {
      this.unchanged = 0;
    } else if (this.pendingChange) {
      this.unchanged++;
    }
    this.pendingChange = false;
    // Desktop throttles preview reads. A skipped frame is not a page change.
    this.previous = { native, text, pixels: pixels ?? (samePage ? this.previous?.pixels : undefined) };
    this.initial ??= this.previous;
    return { native, pixels, unchanged: this.unchanged };
  }

  advanced() {
    this.unchanged = 0;
    this.cycle = undefined;
    this.path = [];
  }

  afterDecision(name: string, outcome: string) {
    // Repetition changes the next decision hint, never the time budget.
    this.pendingChange = outcome === 'dispatched' && name !== 'verified_search' && name !== 'pause_video_center';
  }
}
