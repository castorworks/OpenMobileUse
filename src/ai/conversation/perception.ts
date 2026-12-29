import { imageFrame, matchNavigation, modelImage, type NavigationAnchor } from '../../perception/image/matching.js';
import { recognitionImage, statusBarFraction } from '../../perception/image/status-bar.js';
import sharp from 'sharp';
import { readScreenText, recognizeScreenText, screenLines, uniqueTextTargets, type ScreenTextRecognizer, type ScreenTextLine } from '../../perception/ocr/text.js';
import { observationImage, sameVerifiedTextSurface, sameVerifiedVisualWindow, screenshotSize } from '../../perception/capture.js';
import { wechatSearchWindow } from '../../devices/android/visual-motion.js';
import { sensitiveText } from '../../execution/field-safety.js';
import { accessGate } from './access-gate.js';
import { nativeLabelPrefix } from './native-label.js';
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

export function screenControls(view: View, visualPoint: Point | undefined, previousLabels: Set<string> | undefined,
  request: string, collecting = false, positions = false) {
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
    const fullLabel = node.labels.join(' · ');
    const label = nativeLabelPrefix(fullLabel);
    const summary = {
      ref,
      id: node.id.slice(0, 90),
      label,
      ...(label !== fullLabel && { truncated: true }),
      ...(icon && normalizedCenter(icon)),
      ...((collecting || positions || /视频标题|video titles?/iu.test(request)) && node.labels.length && {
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

type Reading = Point & { text: string; appearance?: 'orangeHeader'; statusBar?: true };

function checkReadings(view: View, lines: ScreenTextLine[]) {
  if (lines.some(line => {
    const text = line.text.normalize('NFKC');
    return sensitiveText.test(text) || sensitiveText.test(text.replace(/\s+/gu, ''));
  }) ||
      accessGate(view, new Map(lines.map((line, i) => [String(i), line]))))
    throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
}

function dynamicLabels(view: View, lines: ScreenTextLine[], includeStatusBar = false) {
  checkReadings(view, lines);
  const motion = view.visualMotion;
  const top = statusBarFraction(view);
  return uniqueTextTargets(lines, includeStatusBar ? 0 : top).filter(line =>
    line.confidence >= .8 && line.confidence <= 1 &&
    !/^(?:\d[ -]?){4,}$|(?:\d[ -]?){10,}/u.test(line.text.trim()) &&
    !(motion && line.x >= motion.left && line.x <= motion.right && line.y >= motion.top && line.y <= motion.bottom))
    .map(({ text, x, y, appearance }) => ({ text, ...normalizedCenter({ x, y }), ...(appearance && { appearance }) }));
}

// Segmentation on a moving page can round an unchanged label centre by one
// pixel. For read-only evidence, require the pixels around that label to
// agree exactly before accepting even this small difference.
function readingMatch(first: Buffer, next: Buffer, size: { width: number; height: number }, verifyRow = false) {
  const { width, height } = size;
  let pixels: Promise<Buffer[]> | undefined;
  return async (a: Reading, b: Reading) => {
    if (a.text !== b.text) return false;
    if (!verifyRow && a.x === b.x && a.y === b.y) return true;
    if (Math.abs(a.x - b.x) * width > 1.25 || Math.abs(a.y - b.y) * height > 1.25) return false;
    pixels ??= Promise.all([first, next].map(img => sharp(img, { limitInputPixels: 32000000 })
      .removeAlpha().toColourspace('srgb').raw().toBuffer()));
    const [old, current] = await pixels;
    const top = Math.max(0, Math.floor(a.y * height - width * .035));
    const end = Math.min(height, Math.ceil(a.y * height + width * .035));
    const row = (buffer: Buffer) => buffer.subarray(top * width * 3, end * width * 3);
    return row(old).equals(row(current));
  };
}

// On public search cards the green query highlight often splits a name
// or distorts its first glyph. Re-read just the title and type using the
// red channel (both green and black text become dark). A candidate must
// have the matching type below it in both full and local recognition.
const accountType = (text: string) => /^(?:服务号|服務號|公众号|公眾號|订阅号|訂閱號|小程序)$/.test(text.replace(/\s+/gu, ''));
const sameTitleRow = (title: Point, type: Point, ratio: number) =>
  title.x >= type.x - .085 && title.x < type.x + .36 &&
  (type.y - title.y) * ratio > .043 && (type.y - title.y) * ratio < .093;

function accountReader(view: View, recognize: ScreenTextRecognizer = recognizeScreenText): ScreenTextRecognizer {
  return async (png, size, signal) => {
    const lines = await recognize(png, size, signal);
    const { width, height } = size;
    const types = lines.filter(l => accountType(l.text) && l.confidence >= .85 && l.confidence <= 1 &&
      l.x > .275 && l.x < .49 && l.y > .24 && l.y < .96);
    if (width < 360 || height < width * 1.65 || !types.length) return lines;
    // Never replace a blocking prompt or sensitive reading with crop output.
    checkReadings(view, lines);
    const result = [...lines];
    for (const type of types.slice(0, 3)) {
      const prior = lines.filter(l => sameTitleRow(l, type, height / width));
      if (prior.length !== 1 || !/\p{L}/u.test(prior[0].text) || sensitiveText.test(prior[0].text) ||
          sensitiveText.test(prior[0].text.replace(/\s+/gu, '')) ||
          /登录|登入|驗證|验证|授权|权限|login|sign in/i.test(prior[0].text.replace(/\s+/gu, ''))) continue;
      const left = Math.round(width * .257), top = Math.round(type.y * height - width * .108);
      const w = Math.round(width * .64), h = Math.round(width * .149);
      const crop = await sharp(png).extract({ left, top, width: w, height: h }).removeAlpha().extractChannel(0).png().toBuffer();
      signal.throwIfAborted();
      const local = (await recognize(crop, { width: w, height: h }, signal)).map(l => ({ ...l,
        x: (left + l.x * w) / width, y: (top + l.y * h) / height }));
      const [title, extra] = local.filter(l => sameTitleRow(l, type, height / width));
      const sameType = local.some(l => l.confidence >= .8 && l.text.replace(/\s+/gu, '') === type.text.replace(/\s+/gu, '') &&
        Math.abs(l.y - type.y) * height < .012 * width && Math.abs(l.x - type.x) < .03);
      if (title && !extra && sameType && title.confidence >= .84 && title.confidence <= 1 &&
          Math.abs(title.x - prior[0].x) < .045 && Math.abs(title.y - prior[0].y) * height < .012 * width &&
          /\p{L}/u.test(title.text)) {
        const index = result.indexOf(prior[0]);
        if (index >= 0) result[index] = title;
      }
    }
    return result;
  };
}

// The centre gutter of the public video grid separates independent
// captions. Keep full-frame recognition for gate checks. Never use a
// cropped reading to authorize a gesture.
function cardReader(view: View, recognize: ScreenTextRecognizer = recognizeScreenText): ScreenTextRecognizer {
  return async (png, size, signal) => {
    const lines = await recognize(png, size, signal);
    const { width, height } = size;
    if (width < 360 || height < width * 1.65) return lines;
    const top = Math.round(height * .174), h = Math.floor(height * .79);
    const gutter = Math.max(4, Math.floor(width * .012));
    const gap = await sharp(png).extract({ left: Math.floor((width - gutter) / 2), top, width: gutter, height: h })
      .greyscale().raw().toBuffer();
    if (gap.filter(v => v < 220).length > gap.length * .12) return lines;
    const divided = (y: number) => {
      const centre = Math.round(y * height) - top, margin = Math.round(width * .014);
      if (centre < margin || centre >= h - margin) return false;
      return !gap.subarray((centre - margin) * gutter, (centre + margin) * gutter).some(v => v < 198);
    };
    const w = Math.round(width * .468);
    const halves = await Promise.all([.018, .512].map(async x => {
      signal.throwIfAborted();
      const left = Math.round(width * x);
      const part = await sharp(png).extract({ left, top, width: w, height: h }).png().toBuffer();
      return (await recognize(part, { width: w, height: h }, signal)).map(line => ({
        ...line, x: (left + line.x * w) / width, y: (top + line.y * h) / height,
      }));
    }));
    // Check all raw recognitions before removing cross-column duplicates.
    // A page gate may appear only in a whole line or only in a crop.
    checkReadings(view, lines);
    checkReadings(view, halves.flat());
    return separateCardReadings(lines, halves, divided);
  };
}

// Never offer a whole-page line as one finding when the two sides each
// contain their own text. Keep uncertain half-lines out of the candidate
// set as well. The normal confidence, motion and third-frame checks follow.
export function separateCardReadings(lines: ScreenTextLine[], halves: ScreenTextLine[][],
  divided: (y: number) => boolean) {
  const [left, right] = halves;
  const aligned = (a: ScreenTextLine, b: ScreenTextLine) => Math.abs(a.y - b.y) < .007;
  const clean = (text: string) => text.replace(/\s+/gu, '').toLowerCase();
  const paired = (l: ScreenTextLine) => divided(l.y) && left.some(a => aligned(a, l) && a.x < .46 &&
    (right.some(b => aligned(b, l) && b.x > .54) ||
     (a.x < .34 && clean(l.text) === clean(a.text) + '更多')));
  const split = (l: ScreenTextLine) => l.x > .31 && l.x < .69 && paired(l);
  const whole = lines.filter(l => !split(l));
  const fragments = halves.flat().filter(hit => {
    if (!divided(hit.y)) return false;
    if (whole.some(l => aligned(l, hit) && (Math.abs(l.x - hit.x) < .045 ||
        (l.x > .31 && l.x < .69 && !paired(l))))) return false;
    // A label cut by the crop edge may be a partial reading of a full
    // width result. Prefer the complete reading in that case.
    return !whole.some(l => aligned(l, hit) &&
      l.text.replace(/\s+/gu, '').includes(hit.text.replace(/\s+/gu, '')));
  });
  return [...whole, ...fragments].sort((a, b) => a.y - b.y || a.x - b.x);
}

// A third, independently checked frame is required after the decision.
// This proof is only for saving or citing text. It has no gesture scope.
export async function verifyDynamicText(
  device: StepDevice, captured: Awaited<ReturnType<typeof inspectFrame>>, fresh: View, refs: string[],
  signal: AbortSignal, recognize: ScreenTextRecognizer = recognizeScreenText,
) {
  const compatible = captured.verifyRows ? sameVerifiedTextSurface : sameVerifiedVisualWindow;
  if (!captured.dynamicRead || !captured.ocrView || !compatible(captured.ocrView, fresh))
    throw Error('STALE_OBSERVATION');
  signal.throwIfAborted();
  const image = await observationImage(device, fresh);
  if (!captured.ocrImage) throw Error('STALE_OBSERVATION');
  const size = screenshotSize(image, fresh);
  const reader = captured.splitCards ? cardReader(fresh, recognize) : captured.verifyRows ? accountReader(fresh, recognize) : recognize;
  const recognition = await recognitionImage(fresh, image, captured.includeStatusBar);
  const lines = await screenLines(fresh, recognition, signal, reader);
  signal.throwIfAborted();
  const targets = dynamicLabels(fresh, lines, captured.includeStatusBar);
  const matches = readingMatch(captured.ocrImage, image, size, captured.verifyRows);
  const checked = new Map<string, Reading>();
  for (const ref of refs) {
    const prior = captured.screenText.get(ref);
    const current = prior && targets.find(line => prior.text === line.text);
    if (!prior || !current || prior.appearance !== current.appearance || !await matches(prior, current))
      throw Error('STALE_OBSERVATION');
    checked.set(ref, prior);
  }
  return checked;
}

export async function inspectFrame(
  device: StepDevice, identity: string, view: View, signal: AbortSignal,
  { inspectScreen, sendImage, preferText, navigation, insertedText, visualPoint, captureIssue, imageIssue, recognizeText,
    allowDynamicRead, beforeSingleSwipe, afterFinalSwipe, includeStatusBar = false, singleFrame: requestedSingleFrame }: {
    includeStatusBar?: boolean;
    singleFrame?: boolean;
    beforeSingleSwipe?: boolean;
    afterFinalSwipe?: boolean;
    allowDynamicRead?: boolean;
    inspectScreen: boolean; sendImage: boolean; preferText?: boolean; insertedText?: string; visualPoint?: Point; captureIssue?: string;
    imageIssue?: string; recognizeText?: ScreenTextRecognizer; navigation?: NavigationAnchor[];
  },
) {
  const screenText = new Map<string, Reading>();
  let repeatedText: Reading[] | undefined;
  const matched = new Map<string, Point & { label: string; anchor?: NavigationAnchor['anchor']; located?: boolean; iconLens?: boolean }>();
  let textStatus = captureIssue ?? imageIssue;
  let frame: Buffer | undefined;
  let modelFrame: Awaited<ReturnType<typeof modelImage>> | undefined;
  let ocrImage: Buffer | undefined;
  let recognition: Buffer | undefined;
  const bar = statusBarFraction(view);
  let ocrView: View | undefined;
  let readable = false;
  let dynamicRead = false;
  const singleFrame = !!(requestedSingleFrame && inspectScreen && captureIssue === undefined && view.visualFallback);
  const verifyRows = !singleFrame && !!(beforeSingleSwipe || afterFinalSwipe) && !!view.visualFallback && wechatSearchWindow(view);
  const splitCards = verifyRows && !!afterFinalSwipe;
  if (inspectScreen && captureIssue === undefined) {
    try {
      // Without a tree, check local text for sign-in or verification prompts
      // before exposing the same frame to an authorized image model.
      if (view.visualFallback || !sendImage || visualPoint || preferText || includeStatusBar) {
        const reader = splitCards ? cardReader(view, recognizeText) : verifyRows ? accountReader(view, recognizeText) : recognizeText;
        const scan = await readScreenText(device, identity, view, signal, undefined, reader,
          { allowUnavailable: true, allowDynamicRead, verifyRows, includeStatusBar, singleFrame });
        ocrImage = scan.image;
        recognition = scan.recognition;
        ocrView = scan.view;
        if (scan.observedLines) {
          const targets = new Set(scan.targets);
          const context = scan.observedLines.filter(l => !targets.has(l) && l.y >= bar && l.confidence >= .8 && l.confidence <= 1)
            .slice(0, 32).map(l => ({ text: l.text.slice(0, 80), ...normalizedCenter(l) }));
          if (context.length) repeatedText = context;
        } else if (scan.excluded?.length) checkReadings(view, scan.excluded);
        if (scan.changing) {
          dynamicRead = true;
          const initial = dynamicLabels(view, scan.changing.lines, includeStatusBar);
          const latest = dynamicLabels(scan.view, scan.changing.confirmation, includeStatusBar);
          const matches = readingMatch(scan.image, await observationImage(device, scan.view), screenshotSize(scan.image, view), verifyRows);
          for (const line of initial.slice(0, observationItemLimit)) {
            const hit = latest.find(hit => hit.text === line.text);
            if (hit && hit.appearance === line.appearance && await matches(line, hit))
              screenText.set('v' + (screenText.size + 1), line);
          }
        }
        for (const { text, x, y, appearance } of scan.targets.slice(0, observationItemLimit)) {
          screenText.set('v' + (screenText.size + 1), {
            text,
            ...(y < bar && { statusBar: true as const }),
            ...(appearance && { appearance }),
            // Direct dispatch uses this centre without re-running OCR.
            x: singleFrame ? Number(x.toFixed(4)) : Math.round(x * 100) / 100,
            y: singleFrame || (bar && Math.abs(y - bar) < .01) ? Number(y.toFixed(4)) : Math.round(y * 100) / 100,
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
    if (!dynamicRead && ocrImage && navigation?.length) {
      for (const icon of await matchNavigation(ocrImage, navigation))
        if (icon.y >= bar) matched.set('h' + (matched.size + 1), icon);
    }
    // Fall back to the old readability heuristic only without a known bar.
    // A toolbar immediately below a short bar is still legitimate content.
    readable = [...screenText.values()].some(({ text, y }) =>
      (includeStatusBar || bar > 0 || y > 0.05) && /\p{Script=Han}|[\p{L}\p{N}]{2}/u.test(text));
    // A cursor advance cannot prove what an IME actually committed. When
    // possible, show the existing frame if local text misses the expected echo.
    const compact = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const missingEcho = insertedText && ![...screenText.values()].some(line =>
      compact(line.text).includes(compact(insertedText)));
    if (!dynamicRead && sendImage && (!preferText || missingEcho || (!readable && !matched.size))) {
      frame = ocrImage ?? await imageFrame(device, identity, view, signal);
      recognition ??= await recognitionImage(view, frame, includeStatusBar);
      modelFrame = await modelImage(recognition);
    }
  }
  // A read-only row proof never grants a gesture. Only offer the already
  // requested single swipe if both original observations also satisfy the
  // normal whole-screen guard. Dispatch repeats that guard on a fresh view.
  const stableForSwipe = !!beforeSingleSwipe && verifyRows && !!ocrView && sameVerifiedVisualWindow(view, ocrView)
    && view.visualFallback?.fingerprint === ocrView.visualFallback?.fingerprint;
  const cardHints = new Map<string, string>();
  if (dynamicRead && verifyRows) {
    for (const type of screenText.values()) {
      if (!accountType(type.text)) continue;
      const [title, extra] = [...screenText].filter(([, line]) => sameTitleRow(line, type, view.height / view.width));
      if (title && !extra) cardHints.set(title[0], type.text.replace(/\s+/gu, ''));
    }
  }
  return { frame, modelFrame, ocrImage, recognition, bar, includeStatusBar, ocrView, textStatus, screenText, matched, readable, cardHints,
    singleFrame, repeatedText, dynamicRead, verifyRows, splitCards, stableForSwipe };
}

export async function addIconHints(
  captured: Awaited<ReturnType<typeof inspectFrame>>, signal: AbortSignal, detect = scanIcons,
) {
  const image = captured.recognition ?? captured.ocrImage ?? captured.frame;
  if (!image || captured.dynamicRead) return;
  const { icons, iconStatus } = await detect(image, signal);
  let count = 0;
  for (const { name, confidence, x, y } of icons) {
    if (confidence < 0.7 || count >= 24) break;
    if (y < captured.bar) continue;
    if ([...captured.matched.values()].some(p => Math.hypot(p.x - x, p.y - y) < 0.01)) continue;
    captured.matched.set('i' + ++count, { label: name, ...normalizedCenter({ x, y }), iconLens: true });
  }
  return { iconStatus, detected: icons.length, offered: count };
}
