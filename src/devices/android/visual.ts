import { setTimeout as sleep } from 'node:timers/promises';
import { screenshotSize, visualView } from '../../perception/capture.js';
import { xmlControls } from '../../perception/layout/native.js';
import { AppiumError, observed, request } from '../appium/protocol.js';
import type { View } from '../types.js';
import type { AndroidAdapter } from './adapter.js';
import { visualSample, type VisualSample } from './visual-motion.js';
import { checkVisualWindow, visualWindowProbe } from './visual-safety.js';

function missingHierarchy(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (['OBSERVATION_TIMEOUT', 'OBSERVATION_INCOMPLETE', 'LAYOUT_UNAVAILABLE'].includes(error.message)) return true;
  // UiAutomator2 reports a root-node timeout as an "unknown error".
  // Never turn a lost session, authorization or bridge failure into a tap.
  return error instanceof AppiumError && error.code === 'unknown error' &&
    /root AccessibilityNodeInfo|root node (?:is|was) null|cannot get (?:the )?root node/i.test(error.message);
}

type HierarchyFailure = 'missing-root' | 'empty-controls';

async function nativeView(url: string, view: View): Promise<View | HierarchyFailure | undefined> {
  // A truncated reply often clears on the next read. Keep a short recovery
  // window, but never repeat a slow root-node timeout.
  const start = performance.now();
  let onlyEmpty = true;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const layout = await observed(request<string>(url + '/source', 'GET'));
      if (typeof layout !== 'string' || !layout.trim()) throw Error('LAYOUT_UNAVAILABLE');
      const controls = xmlControls('android', layout, view.app, view.width, view.height);
      if (controls.length) return { ...view, layout, controls };
    } catch (error) {
      if (!missingHierarchy(error)) throw error;
      if (error instanceof AppiumError) return 'missing-root';
      onlyEmpty = false;
    }
    if (performance.now() - start >= 500 || attempt === 3) break;
    await sleep(50);
  }
  // Every attempt must have produced valid XML with no usable app controls.
  if (onlyEmpty) return 'empty-controls';
}

async function sample(png: Buffer, view: View) {
  screenshotSize(png, view);
  const { default: sharp } = await import('sharp');
  const { data, info: { width, height } } = await sharp(png, { limitInputPixels: 32_000_000 })
    .resize(256, 256, { fit: 'outside', kernel: 'linear', withoutEnlargement: true })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
    .catch(() => { throw Error('INVALID_PNG'); });
  // Secure screenshots can contain just a black app surface and system bars.
  const body = data.subarray(Math.floor(height * 0.1) * width * 3, Math.ceil(height * 0.9) * width * 3);
  if (!body.some((n, i) => Math.abs(n - body[i % 3]) > 5)) throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
  return { data, width, height };
}

type Failure = {
  app: string; window: string; cause?: HierarchyFailure; retryAt: number; appUntil: number; confirmed: boolean;
  sample?: VisualSample; expiry: NodeJS.Timeout;
};

function searchPage(window: string) {
  const activity = window?.replace(/^com\.tencent\.mm(?=\.)/, '');
  if (activity === '.ui.LauncherUI') return 'launcher';
  if (activity === '.plugin.fts.ui.FTSMainUI') return 'search';
  if (/^\.plugin\.webview\.ui\.tools\.fts\.MMFTS(?:SOSHome|SearchTab)WebViewUI$/.test(activity)) return 'results';
}

function shareFailure(prior: Failure, window: string, now: number) {
  if (!prior.confirmed || now >= prior.appUntil) return false;
  if (prior.cause === 'missing-root') return true;
  const from = searchPage(prior.window), to = searchPage(window);
  return prior.cause === 'empty-controls' &&
    ((from === 'launcher' && to === 'search') || (from === 'search' && to === 'results'));
}

// Share the cooldown across runs on one phone. A fresh observation always
// checks the active window and takes a new screenshot, including on rebind.
export class AndroidHierarchy {
  constructor(private readonly localFrame?: (id: string, view: View) => Promise<Buffer | undefined>) {}

  private readonly failures = new Map<string, Failure>();

  // A root-node timeout alone can exceed the live gesture's entire deadline.
  // Defer the next probe only for a known failure on the same activity.
  deferRetry(id: string) {
    const entry = this.failures.get(id);
    if (entry) {
      entry.retryAt = Math.max(entry.retryAt, performance.now() + 10_000);
      entry.expiry.refresh();
    }
  }

  async read(adapter: AndroidAdapter, describe: () => Promise<View>, verify: (view: View) => Promise<void>) {
    const { id, url } = adapter.session;
    const prior = this.failures.get(id);
    const [view, probe] = await Promise.all([
      describe(), prior && performance.now() < prior.retryAt ? visualWindowProbe(adapter) : undefined,
    ]);
    const { app, window } = view;
    const now = performance.now();
    const sameActivity = prior?.app === app && prior.window === window;
    const reuse = prior?.app === app && now < prior.retryAt && (sameActivity || shareFailure(prior, window, now));
    let failure: Failure;
    if (!reuse) {
      clearTimeout(prior?.expiry);
      this.failures.delete(id);
      const native = await nativeView(url, view);
      if (typeof native === 'object') {
        await verify(view);
        return native;
      }
      // Empty controls are weaker evidence than a missing root. Only share
      // them along WeChat's forward search path, without renewing the deadline.
      const page = app === 'com.tencent.mm' && searchPage(window);
      const shareable = app === 'com.tencent.mm' && (native === 'missing-root' ||
        (native === 'empty-controls' && (page === 'launcher' || page === 'search')));
      const appUntil = shareable ? performance.now() + 60_000 : 0;
      const expiry = setTimeout(() => this.failures.delete(id), 75_000).unref();
      failure = { app, window, cause: native, retryAt: appUntil || performance.now() + 30_000, appUntil, expiry, confirmed: false,
        sample: sameActivity ? prior?.sample : undefined };
      this.failures.set(id, failure);
    } else {
      failure = prior;
      // A transient activity can disappear during screenshot capture. Drop
      // its predecessor's pixels without losing an already verified failure.
      if (!sameActivity) failure.sample = undefined;
    }
    // The source request may have taken ten seconds. Discard any earlier
    // probe and verify the device again immediately before the screenshot.
    const before = reuse && probe ? probe(app, window, view) : await checkVisualWindow(adapter, app, window, view);
    const local = this.localFrame && await this.localFrame(id, { ...view, windowIdentity: before.identity })
      .catch(() => undefined);
    const image = local ?? await adapter.session.screenshot();
    const [current, after] = await Promise.all([
      sample(image, view), checkVisualWindow(adapter, app, window, view), verify(view),
    ]);
    if (before.identity !== after.identity || before.statusBarHeight !== after.statusBarHeight)
      throw Error('STALE_OBSERVATION');
    const verified = { ...view, windowIdentity: before.identity, visualStatusBarHeight: before.statusBarHeight };
    const stable = failure.sample = visualSample(verified, current, failure.sample);
    failure.window = window;
    failure.confirmed = true;
    if (stable.motion) verified.visualMotion = stable.motion;
    return visualView(verified, stable.fingerprint, image);
  }
}
