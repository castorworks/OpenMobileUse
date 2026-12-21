import { uniqueSelector } from '../../execution/selectors.js';
import type { Bounds, Control, Selector, View } from '../../devices/types.js';

export type Reading = { checked?: boolean; value?: string; label?: string };
export const maxDemonstrationSteps = 1000;
export type DemonstrationStep = Record<string, unknown> & { action: string };
export type RecordedStep = DemonstrationStep & {
  inApp: string;
  reading?: Reading;
  screen?: { width: number; height: number; rotation: number; anchors: Selector[];
    editor?: Bounds & { id: string; role: string } };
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
export function recordStep(view: View, command: DemonstrationStep, node?: Control): RecordedStep {
  const item: RecordedStep = { ...command, inApp: view.app };
  const observed = reading(node);
  if (observed) item.reading = observed;
  if (
    ['swipe', 'drag', 'longPress', 'doubleTap', 'placeCursor', 'editMenu', 'handoffText'].includes(command.action) ||
    ((command.action === 'input' || command.action === 'check') && node?.editable && !command.id && !command.label) ||
    (command.action === 'tap' && 'x' in command) ||
    (command.action === 'back' && !node)
  ) {
    const anchors: Selector[] = [];
    for (const c of command.action === 'handoffText' ? [] : view.controls) {
      if (c.secret || c.editable || !c.labels.length) continue;
      const selector = uniqueSelector(view, c, false);
      if (selector) anchors.push(selector);
      if (anchors.length >= 3) break;
    }
    item.screen = { width: view.width, height: view.height, rotation: view.rotation, anchors };
    // A different editor on the same page can also open the same menu.
    // Save its identity and bounds, never the phone's clipboard.
    if (command.action === 'editMenu' || command.action === 'placeCursor' || command.action === 'handoffText') {
      const editors = view.controls.filter(c => c.editable && c.focused && !c.secret);
      if (editors.length > 1) throw Error('AMBIGUOUS_ELEMENT');
      if (editors.length === 1) {
        const { id, role, bounds, value } = editors[0];
        // Some accessibility trees fall back to the displayed text for
        // a missing identifier. Do not persist it as an editor identity.
        if (command.action === 'handoffText' && value && id === value)
          throw Error('HANDOFF_FIELD_UNAVAILABLE');
        item.screen.editor = { id, role, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      }
    }
  }
  return item;
}
