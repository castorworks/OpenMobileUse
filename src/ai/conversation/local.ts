import { setTimeout as sleep } from 'node:timers/promises';
import type { Platform, StepDevice, View } from '../../devices/types.js';
import { executeAppAction } from '../../execution/app-actions.js';
import { ActionExecutor } from '../../execution/executor.js';
import { guardObservation, observationId, screenAvailable } from '../../execution/guards.js';
import { sameVerifiedVisualWindow } from '../../perception/capture.js';
import type { ActionConstraints } from '../../shared/runs.js';
import { backgroundTarget, isHomeCommand, settingsName } from '../../shared/home.js';
import { appNameMatches, knownAppName } from '../../shared/app-names.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import { CollectionApp } from './collection-app.js';
import { matchingControls, uniqueSelector } from '../../execution/selectors.js';
import { readObservation } from '../../execution/observation.js';
import { popupButton } from '../../skills/dialog.js';
import { checkTaskLock } from '../../skills/readiness.js';

// Older conversations can contain literal arguments intended only for the
// host. Reject a retired command before planning, even in a compound request.
export function isRetiredInvocation(query: string) {
  const text = instruction(query);
  return /^\/locate(?:\s|$)/i.test(text) || /^(?:运行\s*|run\s+)[a-z][\w.-]*@\d+/iu.test(text) ||
    /^(?:执行|运行|重放|回放|启动|播放)\s*(?:一下\s*)?(?:我的\s*)?(?:录制的?\s*)?脚本/iu.test(text) ||
    /^(?:执行|运行|重放|回放|启动|播放).+脚本$/iu.test(text) ||
    /^(?:run|execute|replay|play|start)\s+(?:(?:the|my)\s+)?(?:recorded\s+)?script\b/iu.test(text) ||
    /\bscript:[a-f0-9-]{36}\b/i.test(text);
}

type LocalOperation = { kind: 'dismissPopup' | 'skipAd' } | { kind: 'goHome'; appName?: string }
  | { kind: 'handoffText'; appName: string; label: string };

export function permitsLocal(operation: LocalOperation, mode?: ActionConstraints['mode']) {
  return !mode || mode === 'operate' || (mode === 'read' && operation.kind === 'goHome');
}

function instruction(query: string) {
  return query.trim().replace(/^(?:(?:请|帮我|麻烦|please\b)\s*)+/iu, '').replace(/[。！!.]$/u, '').trim();
}

export async function foregroundMatches(view: View, name: string, device: StepDevice, platform: Platform, signal: AbortSignal) {
  if (settingsName.test(name)) return view.app === bluetoothDefinition.apps[platform];
  if (knownAppName(name, platform)) return appNameMatches(platform, view.app, name);
  return new CollectionApp(name, platform).check(view, device, signal);
}

// A compound task remains under planner control. An explicit navigation
// clause can still use Home while a video makes point targets unsafe.
export function requestsHome(query: string) {
  const text = instruction(query).replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/gu, ' ');
  return text.split(/[,，。;；\n]/u).some(part =>
    isHomeCommand(part.trim().replace(/^(?:然后|接着|最后|再|(?:and )?then )\s*/iu, '')));
}

// A single complete literal can contain words like "send".
// Do not infer any additional operation from that data.
function literal(raw: string) {
  const s = raw.trim();
  const quoted = /^(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)")$/u.exec(s);
  if (quoted) return quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4];
  if (!s || /[「」『』“”"?!？！，。；,;]|然后|并且|并提交|接着|之后|不要|禁止|如何|是否|\b(?:then|and|without|not|never)\b/iu.test(s))
    return;
  return s;
}

// These requests never need the planner. Keep handoff values on the device
// and never expose an otherwise blocked dialog to a general model turn.
export function localOperation(query: string): LocalOperation | undefined {
  const s = instruction(query);
  if (isHomeCommand(query)) return { kind: 'goHome' };
  if (/^(?:关闭(?:当前)?(?:应用内|提示)?弹窗|(?:dismiss|close) (?:the )?(?:in-app )?pop-?up)$/iu.test(s))
    return { kind: 'dismissPopup' };
  if (/^(?:跳过(?:开屏)?广告|skip (?:the )?(?:ad|advertisement))$/iu.test(s))
    return { kind: 'skipAd' };
  const background = backgroundTarget(query);
  if (background) return { kind: 'goHome', appName: background };
  const match = /^(?:(?:把|将)当前输入框(?:的)?(?:文字|内容)(?:填入|复制到|转到)|跨应用填入)\s*(.+?)\s*的\s*(.+?)\s*(?:输入框)?$/u.exec(s) ??
    /^transfer (?:the )?(?:current|focused) text to (.+?) in (.+)$/iu.exec(s);
  if (match) {
    const english = /^transfer/i.test(s);
    const appName = literal(match[english ? 2 : 1]), label = literal(match[english ? 1 : 2]);
    if (appName && label) return { kind: 'handoffText', appName, label };
  }
}

function origin(before: View, current: View) {
  if (before.app !== current.app || before.rotation !== current.rotation ||
      before.width !== current.width || before.height !== current.height) throw Error('STALE_OBSERVATION');
  return current;
}

async function dismiss(device: StepDevice, view: View, kind: 'dismissPopup' | 'skipAd', signal: AbortSignal) {
  const skip = kind === 'skipAd';
  const node = popupButton(view, skip);
  if (!node) throw Error('POPUP_TARGET_UNAVAILABLE');
  const selector = uniqueSelector(view, node, false);
  if (!selector) throw Error('AMBIGUOUS_ELEMENT');
  const tap = { kind: 'tap' as const, selector };
  signal.throwIfAborted();
  await device.perform(tap, view, node, signal);
  for (const delay of [100, 180, 300, 500, 750]) {
    await sleep(delay, undefined, { signal });
    await checkTaskLock(device, signal);
    const after = origin(view, await readObservation(() => device.snapshot(), signal));
    if (after.visualFallback || matchingControls(after, selector).length || popupButton(after, skip)) continue;
    screenAvailable(after);
    return;
  }
  throw Error('POPUP_DISMISS_UNVERIFIED');
}

// Home has no pixel target. A change to the image alone is safe only for
// independently verified captures of the same window. Keep the ordinary
// observation checks for all other sources and for every gesture.
export function guardHome(identity: string, view: View, check: (fresh: View) => void) {
  const validate = guardObservation(identity, view, { kind: 'goHome' });
  return (fresh: View) => {
    check(fresh);
    if (identity.startsWith('android:') && sameVerifiedVisualWindow(view, fresh)) return;
    validate(fresh);
  };
}

export async function executeLocal(operation: LocalOperation, view: View, device: StepDevice,
  platform: Platform, signal: AbortSignal, identity: string, check: (fresh: View) => void) {
  if (operation.kind === 'goHome') {
    if (!device.goHome || !device.foregroundApp) throw Error('HOME_UNAVAILABLE');
    const sourceApp = view.app;
    const result = await new ActionExecutor(device, identity, signal).execute({ kind: 'goHome' }, guardHome(identity, view, check));
    if (operation.appName && (!('foregroundApp' in result) || result.foregroundApp === sourceApp))
      throw Error('APP_NOT_BACKGROUNDED');
    return;
  }
  if (operation.kind === 'handoffText') {
    for (const value of [operation.appName, operation.label]) {
      if (value.length > 200 || /[\p{Cc}\p{Cs}\u2028\u2029\uE000-\uE05D]/u.test(value)) throw Error('INVALID_SELECTOR');
    }
    return executeAppAction(operation, view, device, platform, signal);
  }
  await checkTaskLock(device, signal);
  const fresh = await readObservation(() => device.snapshot(), signal);
  screenAvailable(fresh);
  if (observationId('', view) !== observationId('', fresh)) throw Error('STALE_OBSERVATION');
  await dismiss(device, fresh, operation.kind, signal);
}
