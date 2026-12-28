import { ActionExecutor } from '../../execution/executor.js';
import { checkVisualTarget, type StepDevice, type View } from '../../execution/step-model.js';
import { observationImage, sameVerifiedVisualWindow } from '../../perception/capture.js';
import { scanIcons } from '../../perception/iconlens.js';
import { imageTarget } from '../../perception/image/matching.js';
import { stableNavigation } from '../../perception/image/stable-navigation.js';
import type { ActionIntent } from './intent.js';
import type { inspectFrame } from './perception.js';

// Limit this exception to requested navigation. Text from an OCR row, a
// recording or a model reply cannot opt a moving screen into gesture mode.
export function navigationKind(request: string, intent: ActionIntent) {
  if (intent.observeOnly || intent.readOnly) return;
  const goal = request.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '');
  if (/不要|禁止|别点|勿点|\b(?:avoid|never|not|without)\b/iu.test(goal)) return;
  if (/搜索|搜寻|搜尋|搜一下|查找|检索|檢索|\bsearch\b/iu.test(goal)) return 'search';
  if (/返回|退回|回到上一|\b(?:go back|navigate back|back button)\b/iu.test(goal)) return 'back';
}

function compatible(a: View, b: View) {
  return a.rotation === 0 && !a.visualMotion && !!a.visualStatusBarHeight && a.visualStatusBarHeight > 0 &&
    [a, b].every(v => v.recognitionStatusBarHeight === undefined || v.recognitionStatusBarHeight === v.visualStatusBarHeight) &&
    sameVerifiedVisualWindow(a, b);
}

// A dynamic reading never authorizes generic screen coordinates. A fixed
// toolbar control gets one ref backed by two verified Android captures and
// a final independent check on the very frame used to dispatch the tap.
export async function inspectToolbar(
  device: StepDevice, view: View, captured: Awaited<ReturnType<typeof inspectFrame>>,
  kind: 'search' | 'back', signal: AbortSignal, detect = scanIcons,
) {
  const { ocrImage: image, ocrView: second } = captured;
  if (!captured.dynamicRead || !image || !second || !compatible(view, second)) return;
  signal.throwIfAborted();
  if (image !== await observationImage(device, view)) return;
  const { icons, iconStatus } = await detect(captured.recognition ?? image, signal);
  signal.throwIfAborted();
  const scan = { iconStatus, detected: icons.length, offered: 0 };
  if (iconStatus !== 'ok') return { scan };
  const hit = await stableNavigation(image, await observationImage(device, second), icons,
    view.visualStatusBarHeight! / view.height, kind);
  if (!hit) return { scan };
  const point = { x: hit.x, y: hit.y };
  checkVisualTarget(second, { kind: 'visualTap', point });
  const anchor = await imageTarget(image, point).catch(() => undefined);
  signal.throwIfAborted();
  if (!anchor) return { scan };
  const ref = 'navIcon';
  captured.matched.set(ref, { label: hit.name, iconLens: true, anchor, ...point });
  scan.offered = 1;
  let used = false;
  return {
    scan,
    target: {
      ref,
      async tap(identity: string, validate: (fresh: View) => void) {
        if (used) throw Error('STALE_OBSERVATION');
        used = true;
        await new ActionExecutor(device, identity, signal).tapWhen(async fresh => {
          validate(fresh);
          if (fresh === view || !compatible(second, fresh) ||
              !await hit.matches(await observationImage(device, fresh))) throw Error('STALE_OBSERVATION');
          return point;
        });
      },
    },
  };
}
