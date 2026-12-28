import { isWriteTarget } from '../../execution/intent.js';
import { reason } from '../../execution/observation.js';
import { checkVisualBounds, checkVisualTarget, containsPoint, pointInView, type Control, type Point, type View } from '../../execution/step-model.js';
import { imageTarget } from '../../perception/image/matching.js';
import { recognitionImage, statusBarFraction } from '../../perception/image/status-bar.js';
import { locatePoint, type LocatorOptions } from '../tools/locate.js';
import type { AgentTurn } from '../loop/turn.js';
import { searchField } from '../../features/search/verified-search.js';
import { topControlAt } from './perception.js';

export type { LocatorOptions };
export type LocationPolicy = 'open' | undefined;

// Only an explicit locate call may request a lookup. Its description expires
// on the next observation, including when the page has changed.
export class ScreenLocator {
  private pending?: { description: string; page: string };
  private unavailable = false;

  constructor(private turn: AgentTurn, private options?: LocatorOptions) {}

  request(page: string, description: string) {
    this.pending = { description, page };
  }

  begin(page: string, policy: LocationPolicy) {
    const requested = this.pending?.page === page ? this.pending.description : undefined;
    this.pending = undefined;
    const enabled = policy === 'open' && !this.unavailable;
    return { enabled, description: enabled ? requested : undefined, page };
  }

  async resolve(lookup: ReturnType<ScreenLocator['begin']>, png: Buffer, view: View,
    icons: Map<Control, Point>, signal: AbortSignal, recognition?: Buffer, singleFrame = false) {
    const { description } = lookup;
    if (!description) return;
    try {
      const target = await locateTarget(this.turn, description, png, view, icons, this.options, recognition, singleFrame);
      signal.throwIfAborted();
      if (target) return { target, ref: 'l1' };
    } catch (error) {
      signal.throwIfAborted();
      const code = reason(error);
      if (code === 'CONTEXT_BUDGET' || code.startsWith('MODEL_')) {
        this.unavailable = true;
        return { status: 'LOCATOR_UNAVAILABLE' };
      }
      if (code !== 'VISUAL_TARGET_UNCLEAR') throw error;
    }
    return { status: 'VISUAL_TARGET_UNCLEAR' };
  }
}

// An icon may be an enabled decoration inside a disabled or mutating button.
function safePoint(view: View, point: Point, singleFrame: boolean) {
  if (point.y < statusBarFraction(view)) return false;
  const check = singleFrame ? checkVisualBounds : checkVisualTarget;
  check(view, { kind: 'visualTap', point });
  const pixel = pointInView(view, point);
  // A leading icon may be inside a unique, inactive search field. This
  // allows locating that icon, never typing, submitting or targeting a secret.
  const field = view.controls.some(node => node.secret) ? undefined : searchField(view);
  return !view.controls.some(node => containsPoint(node.bounds, pixel) &&
    (!node.enabled || node.secret || isWriteTarget(node) ||
      (node.editable && (node.focused || node !== field))));
}

// The locator cannot issue a gesture. Only a patch which can be identified
// again on this frame gets a one-observation tap ref in the planner.
export async function locateTarget(
  turn: AgentTurn, description: string, png: Buffer, view: View, icons: Map<Control, Point>,
  options?: LocatorOptions, recognition?: Buffer, singleFrame = false,
) {
  const point = await locatePoint(turn, description, recognition ?? await recognitionImage(view, png), icons.values(), options);
  if (!point || !safePoint(view, point, singleFrame)) return;
  const hit = topControlAt(view, point);
  const center = (hit && icons.get(hit)) || point;
  if (center !== point && !safePoint(view, center, singleFrame)) return;
  const anchor = await imageTarget(png, center);
  return { ...center, label: description, anchor, located: true };
}
