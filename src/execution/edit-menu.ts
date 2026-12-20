import type { EditCommand, View } from '../devices/types.js';
import { uniqueSelector, visibleCenter } from './selectors.js';

// Operate on the visible native menu. Never read or synchronize a clipboard
// with the host, or use the contents of an editor as a command.
const labels: Record<EditCommand, string[]> = {
  selectAll: ['全选', '全選', 'select all'],
  copy: ['复制', '複製', 'copy'],
  cut: ['剪切', '剪下', 'cut'],
  paste: ['粘贴', '黏贴', '貼上', 'paste'],
};

export function editMenuTarget(view: View, command: EditCommand) {
  const editors = view.controls.filter(c => c.enabled && c.editable && c.focused && !c.secret);
  const writing = command === 'paste' || command === 'cut';
  if (writing && editors.length !== 1) throw Error('NO_FOCUSED_FIELD');
  const items = view.controls.filter(c => !c.secret && !c.editable && c.enabled &&
    (/MenuItem|Button/i.test(c.role) || c.clickable === true) &&
    c.labels.some(label => Object.values(labels).some(names => names.includes(label.trim().toLowerCase()))));
  const matches = items.filter(c => c.labels.some(label => labels[command].includes(label.trim().toLowerCase())));
  if (!matches.length) throw Error('ELEMENT_NOT_FOUND');
  if (matches.length !== 1) throw Error('AMBIGUOUS_ELEMENT');
  const [node] = matches;
  // A lone "Copy" button outside an editor may be an unrelated app command.
  if (!editors.length && !/MenuItem/i.test(node.role) && items.length < 2) throw Error('ELEMENT_NOT_FOUND');
  const selector = uniqueSelector(view, node);
  if (!selector) throw Error('AMBIGUOUS_ELEMENT');
  visibleCenter(view, node.bounds);
  return { node, selector };
}
