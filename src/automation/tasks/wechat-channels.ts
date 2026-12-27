import sharp from 'sharp';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StepDevice, View } from '../../devices/types.js';
import { ActionExecutor, verifyForeground } from '../../execution/executor.js';
import { checkDeviceLock, screenAvailable } from '../../execution/guards.js';
import { readObservation } from '../../execution/observation.js';
import { uniqueSelector, visibleCenter } from '../../execution/selectors.js';
import { observationImage, sameVerifiedVisualWindow, screenshotSize } from '../../perception/capture.js';
import { recognizeScreenText, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { tapWechatChannels, wechatPackage } from './wechat-route.js';
import { channelsReminder } from './wechat-reminder.js';

const home = '.ui.LauncherUI';
const finder = '.plugin.finder.ui.FinderHomeAffinityUI';
const activity = (v: View) => v.window.replace(/^com\.tencent\.mm(?=\.)/, '');
const compact = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '');

function check(view: View) {
  screenAvailable(view);
  if (view.app !== wechatPackage || view.rotation !== 0 || view.width >= view.height ||
      view.focusedEditorIdentity || view.visualEditorInactive === false || view.visualMotion ||
      view.controls.some(c => (c.focused && c.editable) || /Dialog|Alert|Sheet/.test(c.role)))
    throw Error('WECHAT_CHANNELS_PAGE_UNVERIFIED');
}

function pair(a: View, b: View, page: string) {
  check(a);
  check(b);
  if (activity(a) !== page || activity(b) !== page || a.width !== b.width || a.height !== b.height ||
      a.windowIdentity !== b.windowIdentity || ((a.visualFallback || b.visualFallback) && !sameVerifiedVisualWindow(a, b)))
    throw Error('STALE_OBSERVATION');
}

function nativeTarget(view: View, text: string) {
  const hits = view.controls.filter(c => c.enabled && !c.editable && c.labels.some(l => compact(l) === text));
  if (hits.length !== 1) return;
  const node = hits[0];
  const center = visibleCenter(view, node.bounds);
  const x = center.x / view.width, y = center.y / view.height;
  if (text === '发现' && (x < .50 || x > .75 || y < .84)) return;
  if (text === '视频号' && (x > .56 || y < .09 || y > .75 ||
      !view.controls.some(c => c.labels.includes('扫一扫') && c.bounds.y > node.bounds.y))) return;
  if (text === '推荐' && (y > .16 || x < .5 || x > .85)) return;
  return node;
}

async function nativeTap(executor: ActionExecutor, a: View, b: View, label: string) {
  const window = activity(a);
  pair(a, b, window);
  const first = nativeTarget(a, label), second = nativeTarget(b, label);
  const selector = second && uniqueSelector(b, second, false);
  if (!first || !second || !selector || first.id !== second.id || first.role !== second.role ||
      first.bounds.x !== second.bounds.x || first.bounds.y !== second.bounds.y)
    throw Error('WECHAT_CHANNELS_ENTRY_UNVERIFIED');
  await executor.execute({ kind: 'tap', selector }, fresh => {
    pair(b, fresh, window);
    const current = nativeTarget(fresh, label);
    if (!current || current.id !== second.id || current.role !== second.role ||
        current.bounds.x !== second.bounds.x || current.bounds.y !== second.bounds.y)
      throw Error('STALE_OBSERVATION');
  });
}

// Channels renders the selected tab in white with a short underline.
// Restrict recognition to the label above that underline. A caption or
// recommendation mentioned in a live chat cannot prove the selected tab.
async function recommended(device: StepDevice, view: View, recognize: ScreenTextRecognizer, signal: AbortSignal) {
  if (nativeTarget(view, '推荐')?.checked) return true;
  const png = await observationImage(device, view);
  screenshotSize(png, view);
  const width = 1080, height = 290;
  const header = sharp(png, { limitInputPixels: 32000000 }).resize({ width })
    .extract({ left: 0, top: 0, width, height }).greyscale();
  const pixels = await header.raw().toBuffer();
  const bars: { x: number; y: number; last: number }[] = [];
  for (let y = 116; y < 275; y++) {
    let x = 500;
    while (x < 960) {
      if (pixels[y * width + x] < 190) { x++; continue; }
      const start = x;
      while (x < 960 && pixels[y * width + x] >= 190) x++;
      const center = Math.round((start + x) / 2);
      if (x - start < 55 || x - start > 140 || center < 575 || center > 890) continue;
      const previous = bars.at(-1);
      if (previous && previous.last + 1 === y && Math.abs(center - previous.x) < 4) previous.last = y;
      else bars.push({ x: center, y, last: y });
    }
  }
  const candidates = bars.filter(bar => bar.last > bar.y && bar.last - bar.y < 12);
  if (candidates.length !== 1) return false;
  const [{ x, y }] = candidates;
  const crop = await sharp(pixels, { raw: { width, height, channels: 1 } })
    .extract({ left: x - 70, top: y - 76, width: 140, height: 72 })
    .negate().threshold(125).png().toBuffer();
  const [line, extra] = await recognize(crop, { width: 140, height: 72, singleLine: true }, signal);
  signal.throwIfAborted();
  return !!line && !extra && compact(line.text) === '推荐' && line.confidence >= .8 && line.confidence <= 1 &&
    line.x > .3 && line.x < .7 && line.y > .12 && line.y < .9;
}

export async function openWechatChannels(device: StepDevice, identity: string, signal: AbortSignal,
  recognize: ScreenTextRecognizer = recognizeScreenText): Promise<void> {
  if (!identity.startsWith('android:')) throw Error('WECHAT_CHANNELS_UNSUPPORTED');
  signal.throwIfAborted();
  await checkDeviceLock(device);
  const foreground = () => device.foregroundApp();
  if (await readObservation(foreground, signal) !== wechatPackage) {
    await device.launch({ kind: 'switchApp', app: wechatPackage }, target => {
      if (target !== wechatPackage) throw Error('APP_NOT_FOREGROUND');
    }, signal);
    await verifyForeground(foreground, wechatPackage, 10000, signal);
  }
  const read = async () => {
    const view = await readObservation(() => device.snapshot(), signal);
    check(view);
    return view;
  };
  const executor = new ActionExecutor(device, identity, signal);
  const reminder = async (view: View) => view.visualFallback
    ? channelsReminder(await observationImage(device, view), signal, recognize) : undefined;
  const closeReminder = async (a: View, b: View) => {
    if (!b.visualFallback) return false;
    const current = await reminder(b);
    if (!current) return false;
    const previous = await reminder(a);
    if (!previous || previous.x !== current.x || previous.y !== current.y) throw Error('STALE_OBSERVATION');
    await executor.tapWhen(async fresh => {
      pair(b, fresh, finder);
      const hit = await reminder(fresh);
      if (!hit || hit.x !== current.x || hit.y !== current.y) throw Error('STALE_OBSERVATION');
      return hit;
    });
    for (const delay of [350, 800]) {
      await sleep(delay, undefined, { signal });
      const left = await read(), right = await read();
      pair(left, right, finder);
      if (!await reminder(left) && !await reminder(right) &&
          await recommended(device, left, recognize, signal) && await recommended(device, right, recognize, signal))
        return true;
    }
    throw Error('WECHAT_CHANNELS_REMINDER_NOT_CLOSED');
  };
  let a = await read(), b = await read();
  // Re-enter through Discovery rather than advancing the existing feed.
  // Back is only allowed from the verified Channels player, never an editor.
  if (activity(a) === finder) {
    pair(a, b, finder);
    if (await closeReminder(a, b)) return;
    await executor.execute({ kind: 'back' }, fresh => pair(b, fresh, finder));
    await sleep(300, undefined, { signal });
    a = await read();
    b = await read();
  }
  pair(a, b, home);
  if (!b.visualFallback && !nativeTarget(b, '视频号')) {
    await nativeTap(executor, a, b, '发现');
    await sleep(300, undefined, { signal });
    a = await read();
    b = await read();
    pair(a, b, home);
  }
  if (b.visualFallback) await tapWechatChannels(device, identity, a, b, read, signal, recognize);
  else await nativeTap(executor, a, b, '视频号');
  // A slow activity transition can delay the header. Retry reads only.
  for (const delay of [350, 600, 900]) {
    await sleep(delay, undefined, { signal });
    const first = await read();
    if (activity(first) !== finder) continue;
    const second = await read();
    pair(first, second, finder);
    if (await closeReminder(first, second)) return;
    if (await recommended(device, first, recognize, signal) && await recommended(device, second, recognize, signal)) return;
  }
  throw Error('WECHAT_RECOMMENDATION_UNVERIFIED');
}
