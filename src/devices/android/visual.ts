import { setTimeout as sleep } from 'node:timers/promises';
import { observationFailure, observationSignal, readObservation, reportObservationCheck } from '../../execution/observation.js';
import { screenshotSize, verifiedAndroidVisualView } from '../../perception/capture.js';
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

type HierarchyFailure = 'missing-root' | 'empty-controls' | 'source-timeout';

// The service deduplicates diagnostics by name. Distinguish a stalled
// hierarchy from a blocked screenshot or post-capture foreground check.
async function readPhase<T>(read: Promise<T>, phase: 'WINDOW' | 'SOURCE' | 'SCREENSHOT' | 'VERIFY') {
  try {
    return await observed(read);
  } catch (error) {
    if (!observationSignal()?.aborted && error instanceof Error && error.message === 'OBSERVATION_TIMEOUT')
      reportObservationCheck('OBSERVATION_TIMEOUT', 'ANDROID_' + phase + '_TIMEOUT');
    throw error;
  }
}

// Android may expose its own status bar background in the app's decor tree.
// It is only a recognition hint. Never infer an inset from the first app row.
function nativeStatusBarHeight(view: View, controls: View['controls']) {
  if (view.rotation !== 0 || view.width >= view.height || view.app === 'com.android.systemui') return;
  const [bar, duplicate] = controls.filter(node => node.id === 'android:id/statusBarBackground');
  if (!bar || duplicate || bar.role !== 'android.view.View' || bar.clickable !== false) return;
  const { x, y, width, height } = bar.bounds;
  if (x !== 0 || y !== 0 || width !== view.width || height <= 0 || height >= width / 4) return;
  // A fullscreen layout container may start at y=0. A title, icon or button
  // in that strip means there is no unambiguous area to hide.
  if (controls.some(node => node.bounds.y < height && (node.labels.length || node.clickable ||
      node.editable || node.secret || node.focused || node.bounds.width < width ||
      (node !== bar && node.bounds.height <= height)))) return;
  return height;
}

async function nativeView(url: string, view: View): Promise<View | HierarchyFailure | undefined> {
  // A truncated reply often clears on the next read. Keep a short recovery
  // window, but never repeat a slow root-node timeout.
  const start = performance.now();
  let onlyEmpty = true;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const layout = await readPhase(request<string>(url + '/source', 'GET'), 'SOURCE');
      if (typeof layout !== 'string' || !layout.trim()) throw Error('LAYOUT_UNAVAILABLE');
      const controls = xmlControls('android', layout, view.app, view.width, view.height);
      if (controls.length) {
        const recognitionStatusBarHeight = nativeStatusBarHeight(view, controls);
        return { ...view, layout, controls, ...(recognitionStatusBarHeight && { recognitionStatusBarHeight }) };
      }
    } catch (error) {
      observationSignal()?.throwIfAborted();
      if (!missingHierarchy(error)) throw error;
      if (error instanceof AppiumError) return 'missing-root';
      if (error instanceof Error && error.message === 'OBSERVATION_TIMEOUT' && performance.now() - start >= 500)
        return 'source-timeout';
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
    .catch(() => { throw observationFailure('INVALID_PNG', 'ANDROID_VISUAL_PNG_DECODE'); });
  return { data, width, height };
}

function hasAppPixels(
  { data, width, height }: Awaited<ReturnType<typeof sample>>, displayHeight: number, top?: number, bottom?: number,
) {
  // Use the verified app edges when available. Keep one extra sample row out
  // to avoid mixing system bar pixels into the app through interpolation.
  const scale = height / displayHeight;
  const first = top === undefined ? Math.floor(height * 0.1) : Math.ceil(top * scale) + 1;
  const last = bottom === undefined ? Math.ceil(height * 0.9) : Math.floor(bottom * scale) - 1;
  const body = data.subarray(first * width * 3, last * width * 3);
  return body.some((n, i) => Math.abs(n - body[i % 3]) > 5);
}

const motionSources = new WeakMap<View, string>();

export function learnedMotionFrom(before: View, after: View) {
  return !!after.visualMotion && !!before.visualFallback && !before.visualMotion &&
    motionSources.get(after) === before.visualFallback.fingerprint;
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
  constructor(private readonly localFrame?: (id: string, view: View, sourceTimedOut: boolean) => Promise<Buffer | undefined>) {}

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

  async read(adapter: AndroidAdapter, describe: () => Promise<View>, verify: (view: View, localIdentity?: string) => Promise<void>) {
    const { id, url } = adapter.session;
    const prior = this.failures.get(id);
    const [initial, probe] = await Promise.all([
      readPhase(describe(), 'WINDOW'), prior && performance.now() < prior.retryAt ? visualWindowProbe(adapter) : undefined,
    ]);
    const { app, window } = initial;
    const now = performance.now();
    const sameActivity = prior?.app === app && prior.window === window;
    // A slow /source can still block the session after an in-app transition.
    // Only the verified bridge can provide a fresh window identity here.
    const bridge = prior?.confirmed && prior.cause === 'source-timeout' && adapter.usingBridge && !!initial.windowIdentity;
    const reuse = prior?.app === app && now < prior.retryAt && (sameActivity || bridge || shareFailure(prior, window, now));
    let failure: Failure;
    if (!reuse) {
      clearTimeout(prior?.expiry);
      this.failures.delete(id);
      const native = await nativeView(url, initial);
      if (typeof native === 'object') {
        await readPhase(verify(initial), 'VERIFY');
        return native;
      }
      // Empty controls are weaker evidence than a missing root. Only share
      // them along WeChat's forward search path, without renewing the deadline.
      const page = app === 'com.tencent.mm' && searchPage(window);
      const shareable = app === 'com.tencent.mm' && (native === 'missing-root' ||
        (native === 'empty-controls' && (page === 'launcher' || page === 'search')));
      const appUntil = shareable ? performance.now() + 60_000 : 0;
      const expiry = setTimeout(() => this.failures.delete(id), 75_000).unref();
      // A real timeout blocks UiAutomator2's queue beyond the request
      // deadline. Don't spend a second 20s probe on the same short task.
      const retryDelay = native === 'source-timeout' && this.localFrame ? 65_000 : 30_000;
      failure = { app, window, cause: native, retryAt: appUntil || performance.now() + retryDelay, appUntil, expiry, confirmed: false,
        sample: sameActivity ? prior?.sample : undefined };
      this.failures.set(id, failure);
    } else {
      failure = prior;
      // A transient activity can disappear during screenshot capture. Drop
      // its predecessor's pixels without losing an already verified failure.
      if (!sameActivity) {
        failure.sample = undefined;
        // A new activity can have a working native hierarchy. Keep the
        // longer cooldown only on the activity which actually timed out.
        if (failure.cause === 'source-timeout') failure.retryAt = Math.min(failure.retryAt, now + 30_000);
      }
    }
    // The source request may have taken ten seconds. Discard any earlier
    // probe and verify the device again immediately before the screenshot.
    let view = initial;
    let before;
    try {
      before = reuse && probe ? probe(app, window, view) : await checkVisualWindow(adapter, app, window, view);
    } catch (error) {
      // A launch can settle on another activity during the root-node wait.
      // Never retarget an existing window or a frame already captured.
      if (reuse || initial.windowIdentity ||
          !(error instanceof Error && error.message === 'STALE_OBSERVATION: ANDROID_VISUAL_FOCUS_CHANGED')) throw error;
      if (failure.cause === 'missing-root') {
        // The server returned its own timeout, so the session can describe
        // the new window without another slow accessibility request.
        view = await readPhase(describe(), 'WINDOW');
        if (view.app !== app || view.window === window || view.rotation !== initial.rotation ||
            view.width !== initial.width || view.height !== initial.height) throw error;
      } else if (this.localFrame && failure.cause === 'source-timeout') {
        // A timed-out HTTP request may still block the Appium command queue.
        view = await readObservation(() => adapter.windowAfterTimeout(initial), observationSignal(), [100, 200],
          code => code === 'FOREGROUND_WINDOW_AMBIGUOUS');
      } else throw error;
      before = await checkVisualWindow(adapter, app, view.window, view);
      if (!before.editorInactive) throw error;
      failure.sample = undefined;
      failure.retryAt = Math.min(failure.retryAt, performance.now() + 30_000);
    }
    if (view.windowIdentity && view.windowIdentity !== before.identity)
      throw Error('STALE_OBSERVATION: ANDROID_VISUAL_WINDOW_CHANGED');
    const local = this.localFrame && await this.localFrame(id, { ...view, windowIdentity: before.identity },
      failure.cause === 'source-timeout').catch(error => {
        if (view !== initial) throw error;
        return undefined;
      });
    observationSignal()?.throwIfAborted();
    if (view !== initial && failure.cause === 'source-timeout' && !local) throw Error('SCREENSHOT_UNAVAILABLE');
    const image = local ?? await readPhase(adapter.session.screenshot(), 'SCREENSHOT');
    // A blank frame can arrive before the post-capture protection check.
    // Finish the probes together and give a confirmed block priority.
    const [safety, foreground, pixels] = await Promise.allSettled([
      checkVisualWindow(adapter, app, view.window, view),
      readPhase(verify(view, local && failure.cause === 'source-timeout' ? before.identity : undefined), 'VERIFY'),
      sample(image, view),
    ]);
    if (safety.status === 'rejected') throw safety.reason;
    if (foreground.status === 'rejected') throw foreground.reason;
    const after = safety.value;
    if (before.identity !== after.identity || before.statusBarHeight !== after.statusBarHeight ||
        (view !== initial && !after.editorInactive))
      throw Error('STALE_OBSERVATION: ANDROID_VISUAL_WINDOW_CHANGED_DURING_CAPTURE');
    if (pixels.status === 'rejected') {
      failure.sample = undefined;
      throw pixels.reason;
    }
    const editorInactive = before.editorInactive && after.editorInactive;
    const bottom = editorInactive && before.contentBottom === after.contentBottom ? before.contentBottom : undefined;
    if (!hasAppPixels(pixels.value, view.height, before.statusBarHeight, bottom)) {
      failure.sample = undefined;
      throw Error('OBSERVATION_INCOMPLETE: ANDROID_VISUAL_SCREENSHOT_BLANK');
    }
    const recognitionStatusBarHeight = before.recognitionStatusBarHeight === after.recognitionStatusBarHeight
      ? before.recognitionStatusBarHeight : 0;
    const verified = { ...view, windowIdentity: before.identity, visualStatusBarHeight: before.statusBarHeight,
      ...(recognitionStatusBarHeight !== undefined && { recognitionStatusBarHeight }), visualEditorInactive: editorInactive };
    const priorSample = failure.sample;
    const stable = failure.sample = visualSample(verified, pixels.value, priorSample);
    failure.window = view.window;
    failure.confirmed = true;
    if (stable.motion) {
      verified.visualMotion = stable.motion;
      if (priorSample && !priorSample.motion) motionSources.set(verified, priorSample.fingerprint);
    }
    return verifiedAndroidVisualView(verified, stable.fingerprint, image);
  }
}
