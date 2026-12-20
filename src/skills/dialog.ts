import { setTimeout as sleep } from 'node:timers/promises';
import type { StepDevice, View } from '../execution/step-model.js';
import { containsPoint, visibleCenter } from '../execution/selectors.js';

const dismiss = /^(?:关闭(?:弹窗|提示)?|关掉|稍后再说|稍后提醒|暂不|以后再说|我知道了|知道了|close|dismiss|not now|maybe later|got it)$/i;
const ad = /^(?:跳过(?:此)?广告|跳过开屏广告|skip ad(?:s|vertisement)?)(?:\s*\d{1,2}\s*(?:秒|s))?$/i;

export function popupButton(view: View, skipAd = false) {
  if (!view.app || view.controls.some(c => c.secret)) return;
  const layers = view.controls.filter(c => /Alert|Dialog|Sheet|Popup|Popover|Modal/i.test(c.role));
  const candidates = view.controls.filter(c => c.enabled && !c.editable && c.checked === undefined &&
    (c.clickable === true || /Button/i.test(c.role)) &&
    c.labels.some(label => (skipAd ? ad : dismiss).test(label.trim())));
  if (candidates.length !== 1) return;
  const [button] = candidates;
  const point = visibleCenter(view, button.bounds);
  const inLayer = layers.some(c => containsPoint(c.bounds, point));
  // Apps also draw popovers as ordinary layouts. Require explicit popup
  // semantics for generic labels such as "Close" on those screens.
  if (layers.length ? !inLayer : !skipAd && !/popup|popover|dialog|modal|弹窗|关闭提示/i.test([button.id, ...button.labels].join(' ')))
    return;
  if (view.controls.some(c => c !== button && !layers.includes(c) && containsPoint(c.bounds, point) &&
      (c.editable || c.checked !== undefined || /Button/i.test(c.role)))) return;
  return button;
}

export function hasSystemDialog(view: View) {
  return ['com.android.permissioncontroller', 'com.google.android.permissioncontroller'].includes(view.app) ||
    view.controls.some(c => /Alert|Dialog|Sheet/.test(c.role));
}

// Some system overlays disappear after waking. Never guess a button, grant a
// permission or change a recorded action's target to get past a dialog.
export async function handleSystemDialog(device: StepDevice, initial: View, signal: AbortSignal) {
  let view = initial;
  for (let attempt = 0; attempt < 3 && hasSystemDialog(view); attempt++) {
    if (view.controls.some(c => c.secret || c.editable)) break;
    await sleep(250, undefined, { signal });
    view = await device.snapshot();
  }
  // A persistent dialog is part of the current screen. Leave its buttons to the caller.
  return view;
}
