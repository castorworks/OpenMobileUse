import { imageFrame, matchNavigation, modelImage, type NavigationAnchor } from '../../perception/image/matching.js';
import { readScreenText, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { scanIcons } from '../../perception/iconlens.js';
import {
  anonymousInput, isIconControl, isScreenContainer, pointInView, uniqueSelector, visibleCenter,
  type Control, type Point, type Selector, type StepDevice, type View,
} from '../../execution/step-model.js';
import { reason } from '../../execution/observation.js';
import { coveredLabels, itemSelector } from './collection-session.js';

const observationItemLimit = 1000;

export function topControlAt(view: View, point: Point) {
  const { x, y } = pointInView(view, point);
  for (let i = view.controls.length - 1; i >= 0; i--) {
    const node = view.controls[i];
    const b = node.bounds;
    if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return node;
  }
}

// An opaque or repeated resource ID tells us nothing about the glyph.
// Only a frontmost, fully visible, icon-sized button supplies a centre for pixel verification.
export function visualIcons(view: View) {
  const icons = new Map<Control, Point>();
  const maxSide = Math.min(view.width, view.height) / 6;
  for (const node of view.controls) {
    if (!isIconControl(node) || node.labels.length) continue;
    const b = node.bounds;
    if (b.x < 0 || b.y < 0 || b.x + b.width > view.width || b.y + b.height > view.height) continue;
    const longest = Math.max(b.width, b.height);
    if (longest > maxSide || longest > 2 * Math.min(b.width, b.height)) continue;
    const center = visibleCenter(view, b);
    const point = { x: center.x / (view.width - 1), y: center.y / (view.height - 1) };
    if (topControlAt(view, point) === node) icons.set(node, point);
    if (icons.size >= observationItemLimit) break;
  }
  return icons;
}

export function normalizedCenter(point: Point) {
  return { x: Number(point.x.toFixed(4)), y: Number(point.y.toFixed(4)) };
}

// Dense trees often list layout wrappers before the toolbar and its controls.
function rankedControls(view: View, visualPoint: Point | undefined, request: string) {
  const point = visualPoint && pointInView(view, visualPoint);
  return view.controls
    .filter((n) => !isScreenContainer(view, n))
    .map((node) => {
      const b = node.bounds;
      const atVisualTarget =
        !!point &&
        b.width * b.height < view.width * view.height * 0.15 &&
        point.x >= b.x &&
        point.x < b.x + b.width &&
        point.y >= b.y &&
        point.y < b.y + b.height;
      const interactive =
        node.editable || node.navigation || /Button|Image|Icon|Switch|CheckBox/i.test(node.role);
      const relevant = node.labels.some(label => label.length > 1 && request.includes(label));
      const priority = view.controls.length > observationItemLimit && node.editable && node.enabled && node.focused ? -2 :
        relevant ? -1 : interactive && node.enabled ? 0 : node.labels.length ? 1 : 2;
      return { node, atVisualTarget, priority };
    })
    .sort((a, b) => Number(b.atVisualTarget) - Number(a.atVisualTarget) || a.priority - b.priority);
}

export function screenControls(view: View, visualPoint: Point | undefined, previousLabels: Set<string> | undefined, request: string, collecting = false) {
  const targets = new Map<string, { node: Control; selector: Selector }>();
  const icons = visualIcons(view);
  const hidden = collecting ? coveredLabels(view) : undefined;
  const controls = [];
  for (const { node, atVisualTarget } of rankedControls(view, visualPoint, request)) {
    if (node.secret || hidden?.has(node)) continue;
    if (collecting && !node.labels.length && !node.editable && !node.navigation &&
      !node.clickable && /^(?:Stack|Column|Row|Flex|Blank|RelativeContainer|.*Layout)$/.test(node.role)) continue;
    const selector = (collecting ? itemSelector(view, node) : uniqueSelector(view, node)) ?? anonymousInput(view, node);
    if (!selector) continue;
    const ref = 'n' + (targets.size + 1);
    const icon = icons.get(node);
    const summary = {
      ref,
      id: node.id.slice(0, 90),
      label: node.labels.join(' · ').slice(0, 140),
      ...(icon && normalizedCenter(icon)),
      ...(collecting && node.labels.length && {
        x: Math.round(1000 * (node.bounds.x + node.bounds.width / 2) / view.width) / 1000,
        y: Math.round(1000 * (node.bounds.y + node.bounds.height / 2) / view.height) / 1000,
      }),
      role: node.role.split('.').at(-1)?.slice(0, 90),
      within: selector.within?.slice(0, 140),
      cardX: selector.cardX,
      cardY: selector.cardY,
      enabled: node.enabled,
      atVisualTarget: atVisualTarget || undefined,
      editable: node.editable || undefined,
      focused: (node.editable && node.focused) || undefined,
      checked: node.checked,
      value: node.value?.slice(0, 160),
    };
    targets.set(ref, { node, selector });
    controls.push(summary);
    if (controls.length >= observationItemLimit) break;
  }
  const refs = (fn: (n: Control) => boolean) =>
    [...targets].filter(([, x]) => fn(x.node)).map(([k]) => k);
  const newLabelRefs = previousLabels
    ? refs((n) =>
        !n.editable && !/SeekBar|Slider|Progress/i.test(n.role) &&
        n.labels.some((label) => /\p{L}/u.test(label) && !previousLabels.has(label)),
      )
    : [];
  const tappable = refs(n => n.enabled && !!(n.id || n.labels.length));
  const fields = refs(n => n.enabled && n.editable);
  const navigation = refs(n => n.enabled && !!n.navigation);
  return { targets, controls, newLabelRefs, tappable, fields, navigation, icons };
}

export async function inspectFrame(
  device: StepDevice, identity: string, view: View, signal: AbortSignal,
  { inspectScreen, sendImage, preferText, navigation, insertedText, visualPoint, captureIssue, imageIssue, recognizeText }: {
    inspectScreen: boolean; sendImage: boolean; preferText?: boolean; insertedText?: string; visualPoint?: Point; captureIssue?: string;
    imageIssue?: string; recognizeText?: ScreenTextRecognizer; navigation?: NavigationAnchor[];
  },
) {
  const screenText = new Map<string, { text: string; x: number; y: number }>();
  const matched = new Map<string, Point & { label: string; anchor?: NavigationAnchor['anchor']; located?: boolean; iconLens?: boolean }>();
  let textStatus = captureIssue ?? imageIssue;
  let frame: Buffer | undefined;
  let modelFrame: Awaited<ReturnType<typeof modelImage>> | undefined;
  let ocrImage: Buffer | undefined;
  let ocrView: View | undefined;
  let readable = false;
  if (inspectScreen && captureIssue === undefined) {
    try {
      // Without a tree, check local text for sign-in or verification prompts
      // before exposing the same frame to an authorized image model.
      if (view.visualFallback || !sendImage || visualPoint || preferText) {
        const scan = await readScreenText(device, identity, view, signal, undefined, recognizeText, true);
        ocrImage = scan.image;
        ocrView = scan.view;
        for (const { text, x, y } of scan.targets.slice(0, observationItemLimit)) {
          screenText.set('v' + (screenText.size + 1), {
            text,
            x: Math.round(x * 100) / 100,
            y: Math.round(y * 100) / 100,
          });
        }
        if (scan.unavailable) textStatus = 'SCREEN_TEXT_UNAVAILABLE';
        else if (!screenText.size) textStatus = 'No uniquely readable labels found';
      }
    } catch (error) {
      signal.throwIfAborted();
      if (reason(error) !== 'SCREEN_TEXT_UNAVAILABLE') throw error;
      textStatus = 'SCREEN_TEXT_UNAVAILABLE';
    }
    if (ocrImage && navigation?.length) {
      for (const icon of await matchNavigation(ocrImage, navigation))
        matched.set('h' + (matched.size + 1), icon);
    }
    // If OCR produced no usable content, reuse its validated PNG. Decorative
    // punctuation, keyboard letters and the status bar aren't enough to act.
    readable = [...screenText.values()].some(({ text, y }) =>
      y > 0.05 && /\p{Script=Han}|[\p{L}\p{N}]{2}/u.test(text));
    // A cursor advance cannot prove what an IME actually committed. When
    // possible, show the existing frame if local text misses the expected echo.
    const compact = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const missingEcho = insertedText && ![...screenText.values()].some(line =>
      compact(line.text).includes(compact(insertedText)));
    if (sendImage && (!preferText || missingEcho || (!readable && !matched.size))) {
      frame = ocrImage ?? await imageFrame(device, identity, view, signal);
      modelFrame = await modelImage(frame);
    }
  }
  return { frame, modelFrame, ocrImage, ocrView, textStatus, screenText, matched, readable };
}

export async function addIconHints(
  captured: Awaited<ReturnType<typeof inspectFrame>>, signal: AbortSignal, detect = scanIcons,
) {
  const image = captured.ocrImage ?? captured.frame;
  if (!image) return;
  const { icons, iconStatus } = await detect(image, signal);
  let count = 0;
  for (const { name, confidence, x, y } of icons) {
    if (confidence < 0.7 || count >= 24) break;
    if ([...captured.matched.values()].some(p => Math.hypot(p.x - x, p.y - y) < 0.01)) continue;
    captured.matched.set('i' + ++count, { label: name, ...normalizedCenter({ x, y }), iconLens: true });
  }
  return { iconStatus, detected: icons.length, offered: count };
}
