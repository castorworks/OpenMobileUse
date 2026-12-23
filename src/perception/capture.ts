import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { observationFailure, readObservation } from '../execution/observation.js';
import { changedObservation, observationId, visibleCenter, type StepDevice, type View } from '../execution/step-model.js';
import { captureComparisonView } from './layout/native.js';

type CaptureDevice = StepDevice & {
  settingsScreen?(view: View): { page: string; marker?: string };
};

// A visual observation already owns its verified PNG. Never serialize the
// bytes into layout, observation tokens, chat history or recordings.
const visualImages = new WeakMap<View, Buffer>();

export function visualView(view: View, fingerprint: string, image: Buffer): View {
  view.visualFallback = { fingerprint };
  visualImages.set(view, image);
  return view;
}

export async function observationImage(device: StepDevice, view: View) {
  if (!view.visualFallback) return device.screenshot();
  const image = visualImages.get(view);
  if (!image) throw observationFailure('STALE_OBSERVATION', 'VISUAL_IMAGE_UNAVAILABLE');
  return image;
}

function sameWindow(a: View, b: View) {
  return (
    a.app === b.app &&
    a.window === b.window &&
    a.rotation === b.rotation &&
    a.width === b.width &&
    a.height === b.height
  );
}

export function pngSize(image: Buffer) {
  if (
    image.length < 24 ||
    image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    image.toString('ascii', 12, 16) !== 'IHDR'
  )
    throw observationFailure('INVALID_PNG', 'SCREENSHOT_PNG_HEADER');
  const width = image.readUInt32BE(16),
    height = image.readUInt32BE(20);
  if (!width || !height) throw observationFailure('SCREENSHOT_GEOMETRY_MISMATCH', 'SCREENSHOT_EMPTY_DIMENSIONS');
  return { width, height };
}

export function screenshotSize(image: Buffer, view: View) {
  const { width, height } = pngSize(image);
  if (Math.abs(width / view.width - height / view.height) > 0.02)
    throw observationFailure('SCREENSHOT_GEOMETRY_MISMATCH', 'SCREENSHOT_ASPECT_RATIO');
  return { width, height };
}

export async function captureView(device: CaptureDevice, identity: string, initialView?: View, signal?: AbortSignal) {
  return readObservation(async () => {
    const before = initialView ?? await device.snapshot();
    initialView = undefined;
    const image = await observationImage(device, before);
    const view = await device.snapshot();
    if (!sameWindow(before, view)) throw changedObservation(before, view);
    const { width, height } = screenshotSize(image, view);
    const token = observationId(identity, view);
    const previous = captureComparisonView(before);
    const current = captureComparisonView(view);
    const changed = observationId(identity, previous) !== (current === view ? token : observationId(identity, current));
    // There is no native hit stack to narrow down a moving screenshot.
    if (changed && (before.visualFallback || view.visualFallback)) throw changedObservation(before, view);
    // Keep the CLI diagnostics fields without making Settings classification part of every snapshot.
    const settings = device.settingsScreen?.(view);
    const metadata = {
      observationId: token,
      controlsChangedDuringCapture: changed,
      ...(view.visualFallback && { visualFallback: true }),
      observedAt: new Date().toISOString(),
      app: view.app,
      rotation: view.rotation,
      width,
      height,
      actionWidth: view.width,
      actionHeight: view.height,
      page: settings?.page ?? 'other',
      marker: settings?.marker,
    };
    const controls = view.controls.map((n) => {
      const center = visibleCenter(view, n.bounds);
      return {
        ...n,
        center: {
          x: center.x / Math.max(1, view.width - 1),
          y: center.y / Math.max(1, view.height - 1),
        },
      };
    });
    return { metadata, controls, image, layout: view.layout, before, view };
  }, signal);
}

export async function saveCapture(dir: string, device: CaptureDevice, identity: string) {
  const { metadata, controls, image, layout } = await captureView(device, identity);
  const staging = await mkdtemp(dir + '.');
  try {
    await writeFile(join(staging, 'screen.png'), image, { mode: 0o600 });
    const xml = typeof layout === 'string';
    await writeFile(
      join(staging, xml ? 'layout.xml' : 'layout.json'),
      xml ? (layout as string) : JSON.stringify(layout),
      { mode: 0o600 },
    );
    await writeFile(
      join(staging, 'controls.json'),
      JSON.stringify({ ...metadata, controls }, null, 2) + '\n',
      { mode: 0o600 },
    );
    await rename(staging, dir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { directory: dir, ...metadata };
}
