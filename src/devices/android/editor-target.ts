import type { Bounds, EditorTarget, View } from '../types.js';

// Some custom Android views expose an empty accessibility window but still
// report their native layout. Only use an unambiguous on-screen EditText
// under a full-size root. Coordinates in this dump are parent-relative.
export function androidEditorTarget(dump: string, view: View): EditorTarget | undefined {
  const activity = dump.split(/^\s*ACTIVITY /m).at(-1);
  const component = activity?.split(/\s/, 1)[0];
  const [app, name] = component?.split('/') ?? [];
  const full = (s: string) => s.startsWith('.') ? view.app + s : s;
  if (!activity || app !== view.app || !name || full(name) !== full(view.window) || view.rotation !== 0) return;
  const tree = activity.split(/^\s*View Hierarchy:\s*$/m);
  if (tree.length !== 2) return;
  const stack: { depth: number; box: Bounds; visible: boolean }[] = [];
  let result: EditorTarget | undefined;
  let rootDepth: number | undefined;
  for (const line of tree[1].split('\n')) {
    const m = /^( +)([\w.$]+)\{[\da-f]+ ([A-Z.]+) [A-Z.]+ (-?\d+),(-?\d+)-(-?\d+),(-?\d+)\b/i.exec(line);
    if (!m) continue;
    const depth = m[1].length;
    if (rootDepth !== undefined && depth <= rootDepth) break;
    rootDepth ??= depth;
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
    const parent = stack.at(-1);
    if (parent && parent.depth + 2 !== depth) return;
    const box = { x: (parent?.box.x ?? 0) + Number(m[4]), y: (parent?.box.y ?? 0) + Number(m[5]),
      width: Number(m[6]) - Number(m[4]), height: Number(m[7]) - Number(m[5]) };
    if (!parent && (box.x || box.y || box.width !== view.width || box.height !== view.height)) return;
    const visible = (parent?.visible ?? true) && m[3][0] === 'V' && box.width > 0 && box.height > 0;
    stack.push({ depth, box, visible });
    if (!visible || !m[3].startsWith('VFE') || !/(?:EditText|SearchAutoComplete)$/.test(m[2])) continue;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (stack.some(({ box: b }) => x <= b.x || y <= b.y || x >= b.x + b.width || y >= b.y + b.height)) continue;
    const id = / #([\da-f]+) [\w.]+:id\/[\w.]+/i.exec(line)?.[1];
    if (!id || result) return;
    result = { id, window: view.window, point: { x: x / view.width, y: y / view.height } };
  }
  return result;
}
