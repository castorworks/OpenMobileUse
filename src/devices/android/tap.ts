import {
  cardPoint, containsPoint, guardObservation, resolveControl, screenAvailable, visibleCenter,
  type Bounds, type Control, type Selector, type Step, type View,
} from '../../execution/step-model.js';
import { commentCloseTarget, commentTapPoint, verifyCommentClose, type CommentVideo } from '../../features/video/comment-panel.js';
import { nodeXPath } from '../../perception/layout/native.js';
import { observed, request } from '../appium/protocol.js';
import type { AppiumSession } from '../appium/session.js';
import type { AndroidAdapter } from './adapter.js';

export async function androidTapURL(session: AppiumSession, view: View, node: Control, selector: Selector) {
  const base = nodeXPath('android', view.app, node, selector.label, false);
  const find = (value: string) => session.elementURLs({ using: 'xpath', value });
  const hits = await find(base);
  if (!hits.length) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
  if (hits.length === 1 && !selector.within) return hits[0];

  const card = node.card;
  if (!card || (selector.within && selector.within !== card.label))
    throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
  const scoped = await find(`${base}[${card.ancestor}]`);
  if (!scoped.length) throw new Error('STALE_OBSERVATION');
  if (scoped.length === 1 && selector.cardX === undefined) return scoped[0];

  // Recalculate the reference point in the live card; recycled rows can move as a unit.
  const owners = await find(`${base}/${card.ancestor}`);
  if (owners.length !== 1) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
  const liveCard = await observed(request<Bounds>(owners[0] + '/rect', 'GET'));
  const center = visibleCenter(view, node.bounds);
  const point = cardPoint(
    liveCard,
    selector.cardX ?? (center.x - card.bounds.x) / card.bounds.width,
    selector.cardY ?? (center.y - card.bounds.y) / card.bounds.height,
  );
  const screen = { x: 0, y: 0, width: view.width, height: view.height };
  if (!containsPoint(liveCard, point) || !containsPoint(screen, point))
    throw new Error('STALE_OBSERVATION');
  let match: string | undefined;
  for (const url of scoped) {
    if (!containsPoint(await observed(request<Bounds>(url + '/rect', 'GET')), point)) continue;
    if (match) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
    match = url;
  }
  if (!match) throw new Error('AMBIGUOUS_OR_MISSING_ELEMENT');
  return match;
}

export async function closeCommentPanel(
  adapter: AndroidAdapter, view: View, step: Extract<Step, { kind: 'tap' }>, close: Control,
  original: CommentVideo | undefined, display: string, signal?: AbortSignal,
) {
  const { device, session } = adapter;
  const fresh = await device.snapshot();
  guardObservation('android:' + session.id, view, step, screenAvailable)(fresh);
  const live = commentCloseTarget(fresh, step, 'selector' in step ? resolveControl(fresh, step.selector, false) : undefined);
  if (!live || live.id !== close.id || live.role !== close.role) throw Error('STALE_OBSERVATION');
  const point = commentTapPoint(fresh, live.bounds, display);
  const center = visibleCenter(fresh, live.bounds);
  if (fresh.controls.some(c => c !== live && c.enabled && c.clickable &&
    containsPoint(c.bounds, point) && !containsPoint(c.bounds, center)))
    throw Error('COMMENT_CLOSE_POINT_UNAVAILABLE');
  signal?.throwIfAborted();
  let verified: View | undefined;
  const confirmClose = () => verifyCommentClose(device.snapshot, fresh, live, original, signal);
  await session.touch({ kind: 'tap', point: { x: point.x / (fresh.width - 1), y: point.y / (fresh.height - 1) } }, fresh,
    async () => !!(verified = await confirmClose()));
  verified ??= await confirmClose();
  return { commentPanelClosed: true as const, tapPoint: point, view: verified, close: live, original };
}
