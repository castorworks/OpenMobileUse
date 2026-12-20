import { pointInView, type Point, type Step, type View } from '../execution/step-model.js';

export type Motion = Extract<Step, { from: Point }>;

// Distinct normalized coordinates can coincide on a smaller replay screen.
// Reject the gesture before journaling it, as it could become a long press.
export function motionPoints(view: View, step: Motion) {
  const from = pointInView(view, step.from);
  const to = pointInView(view, step.to);
  if (from.x === to.x && from.y === to.y) throw Error('INVALID_SWIPE');
  return { from, to };
}
