import { uniqueSelector } from '../../execution/selectors.js';
import type { Control, Selector, View } from '../../devices/types.js';

export type Reading = { checked?: boolean; value?: string; label?: string };
type RecordingAction = Record<string, unknown> & { action: string };
export type RecordedStep = RecordingAction & {
  inApp: string;
  reading?: Reading;
  screen?: { width: number; height: number; rotation: number; anchors: Selector[] };
};
function reading(node?: Control): Reading | undefined {
  if (!node || node.secret) return;
  const state: Reading = {};
  if (node.checked !== undefined) state.checked = node.checked;
  if (node.editable && node.value !== undefined) state.value = node.value;
  if (!node.editable && node.labels[0]) state.label = node.labels[0];
  return Object.keys(state).length ? state : undefined;
}

// Geometry-dependent gestures need the original orientation and recognizable page landmarks.
export function recordStep(view: View, command: RecordingAction, node?: Control): RecordedStep {
  const item: RecordedStep = { ...command, inApp: view.app };
  const observed = reading(node);
  if (observed) item.reading = observed;
  if (
    command.action === 'swipe' ||
    ((command.action === 'input' || command.action === 'check') && node?.editable && !command.id && !command.label) ||
    (command.action === 'tap' && 'x' in command) ||
    (command.action === 'back' && !node)
  ) {
    const anchors: Selector[] = [];
    for (const c of view.controls) {
      if (c.secret || c.editable || !c.labels.length) continue;
      const selector = uniqueSelector(view, c, false);
      if (selector) anchors.push(selector);
      if (anchors.length >= 3) break;
    }
    item.screen = { width: view.width, height: view.height, rotation: view.rotation, anchors };
  }
  return item;
}
