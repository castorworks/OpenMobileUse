import { isWriteTarget } from '../../execution/intent.js';
import { reason } from '../../execution/observation.js';
import { checkVisualTarget, containsPoint, pointInView, type Control, type Point, type View } from '../../execution/step-model.js';
import { imageTarget } from '../../perception/image/matching.js';
import { locatePoint, type LocatorOptions } from '../tools/locate.js';
import type { AgentTurn } from '../loop/turn.js';
import { searchEntry } from './collection-route.js';
import { topControlAt } from './perception.js';

export type { LocatorOptions };
export type LocationScope = {
  description: string;
  accepts(view: View, point: Point): boolean;
};
export type LocationPolicy = 'open' | LocationScope | undefined;

// Requests are tied to an observation, never a durable part of the task.
// All routes share the same eligibility, retry and expiry rules. The caller
// supplies either a free-form request or a scope owned by the current goal.
export class ScreenLocator {
  private pending?: { description: string; page: string };
  private attempted?: string;
  private unavailable = false;

  constructor(private turn: AgentTurn, private options?: LocatorOptions) {}

  request(page: string, description: string) {
    this.pending = { description, page };
  }

  begin(page: string, policy: LocationPolicy, automatic: boolean) {
    const requested = this.pending?.page === page ? this.pending.description : undefined;
    this.pending = undefined;
    const scope = policy === 'open' ? undefined : policy;
    const enabled = !!policy && !this.unavailable;
    const auto = enabled && !!scope && automatic && !requested && this.attempted !== page;
    const description = !enabled ? undefined : auto ? scope.description
      : !scope || requested === scope.description ? requested : undefined;
    return { enabled, description, auto, scope, page };
  }

  async resolve(lookup: ReturnType<ScreenLocator['begin']>, png: Buffer, view: View,
    icons: Map<Control, Point>, signal: AbortSignal) {
    const { description, scope, page } = lookup;
    if (!description) return;
    if (scope) this.attempted = page;
    try {
      const target = await locateTarget(this.turn, description, png, view, icons, this.options);
      signal.throwIfAborted();
      if (target && (!scope || scope.accepts(view, target))) return { target, ref: 'l1' };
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
function safePoint(view: View, point: Point) {
  checkVisualTarget(view, { kind: 'visualTap', point });
  const pixel = pointInView(view, point);
  // Some toolbars expose the whole search entry, including its leading
  // icon, as one edit field. Focusing a unique, inactive search entry
  // authorizes neither typing nor submitting. Keep other editors blocked.
  return !view.controls.some(node => containsPoint(node.bounds, pixel) &&
    (!node.enabled || node.secret || isWriteTarget(node) ||
      (node.editable && (node.focused || node !== searchEntry(view)))));
}

// The locator cannot issue a gesture. Only a patch which can be identified
// again on this frame gets a one-observation tap ref in the planner.
export async function locateTarget(
  turn: AgentTurn, description: string, png: Buffer, view: View, icons: Map<Control, Point>,
  options?: LocatorOptions,
) {
  const point = await locatePoint(turn, description, png, icons.values(), options);
  if (!point || !safePoint(view, point)) return;
  const hit = topControlAt(view, point);
  const center = (hit && icons.get(hit)) || point;
  if (center !== point && !safePoint(view, center)) return;
  const anchor = await imageTarget(png, center);
  return { ...center, label: description, anchor, located: true };
}
