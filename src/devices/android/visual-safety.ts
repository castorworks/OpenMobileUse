import { sensitiveText } from '../../execution/field-safety.js';
import type { View } from '../types.js';
import type { AndroidAdapter } from './adapter.js';
import { androidKeyboardState } from './screen.js';

function blocked(): never {
  throw Error('SENSITIVE_OR_BLOCKED_SCREEN');
}

function sensitive(value: string) {
  return sensitiveText.test(value.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replaceAll('_', ' '));
}

function focusedWindow(dump: string, app: string, activity: string) {
  const focus = [...dump.matchAll(/^[ \t]*mCurrentFocus=(Window\{[^\r\n}]+\})[ \t]*$/gm)];
  if (focus.length !== 1) blocked();
  const title = focus[0][1];
  const component = /^Window\{([\da-f]+) (u\d+) ([\w.]+)\/([\w.$]+)\}$/i.exec(title);
  if (!component) blocked();
  const full = (name: string) => name.startsWith('.') ? app + name : name;
  if (component[3] !== app || full(component[4]) !== full(activity)) throw Error('STALE_OBSERVATION');
  if (app === 'com.android.systemui' || sensitive(activity)) blocked();

  // The same activity may have several windows. Only the focused instance's
  // LayoutParams can establish whether its content is protected.
  const entries = dump.split(/^[ \t]*Window #\d+ /m).slice(1).filter(row => row.startsWith(title + ':'));
  if (entries.length !== 1) blocked();
  const entry = entries[0];
  if (/\bmDisplayId=(?!0\b)|\b(?:isOnScreen|isVisible|mHasSurface)=false\b/.test(entry)) blocked();
  const params = /\bmAttrs=(?:WM\.LayoutParams)?\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(entry)?.[1];
  const flags = params && /\bfl=([^\r\n]+)/.exec(params)?.[1].trim();
  if (!flags) blocked();
  // Older Android versions print the bit mask. FLAG_SECURE is 0x2000.
  const mask = /^(?:#|0x)([\da-f]{1,8})\b/i.exec(flags);
  if (/\b(?:FLAG_)?SECURE\b/.test(flags)) blocked();
  if (mask ? (parseInt(mask[1], 16) & 0x2000) : !/^[A-Z][A-Z_\d ]*$/.test(flags)) blocked();
  return title;
}

function checkEditor(dump: string, app: string) {
  const keyboard = androidKeyboardState(dump);
  if (!keyboard) blocked();
  // The dump includes old editor history. Inspect only current EditorInfo
  // sections, including a focused field whose keyboard was just hidden.
  const lines = dump.split(/\r?\n/);
  let found = false;
  for (const [i, line] of lines.entries()) {
    if (!/^\s*(?:mInputEditorInfo|mCurrentTextBoxAttribute|mCurEditorInfo|mCurrentEditorInfo|mCurAttribute):\s*$/.test(line))
      continue;
    const fields = [];
    for (let j = i + 1; j < lines.length && lines[j].search(/\S/) > line.search(/\S/); j++) fields.push(lines[j]);
    const info = fields.join('\n');
    if (keyboard.hidden && info.trim() === 'null') continue;
    const type = Number(/^\s*inputType=(\S+)/m.exec(info)?.[1]);
    const owner = /^\s*packageName=(\S+)/m.exec(info)?.[1];
    if (owner !== app || !Number.isSafeInteger(type) || type < 0 || type > 0xffffffff ||
        (type === 0 ? !keyboard.hidden : ![1, 2, 3, 4].includes(type & 15))) blocked();
    // Password, visible password, web password and numeric PIN variations.
    if ([0x81, 0x91, 0xe1, 0x12].includes(type & 0xfff) ||
        fields.some(field => /\b(?:hintText|fieldName|label)=/.test(field) && sensitive(field))) blocked();
    found = true;
  }
  if (!found && (!keyboard.hidden || /\bmInputStarted=true\b/.test(dump))) blocked();
}

type Display = Pick<View, 'width' | 'height' | 'rotation'>;

// DisplayFrames reports the area left for app content. A stable inset on its
// own can outlive a hidden bar, or belong to a different display.
function statusBarHeight(dump: string, { width, height, rotation }: Display) {
  if (rotation !== 0 || width >= height) return;
  const lines = dump.split(/\r?\n/).map(line => line.trim());
  const unique = (key: string) => {
    const matches = lines.filter(line => line.startsWith(key + '='));
    return matches.length === 1 ? matches[0].slice(key.length + 1) : undefined;
  };
  if (!/^Window\{[\da-f]+ u\d+ StatusBar\}\s+isStatusBarKeyguard=false$/i.test(unique('mStatusBar') ?? '')) return;
  // The IME can shorten the bottom of mContent without moving the
  // status bar. Only exclude the shared top inset. Keep checking the IME.
  const rect = (key: string) => /^\[0,(\d+)\]\[(\d+),(\d+)\]$/.exec(unique(key) ?? '');
  const stable = rect('mStable'), content = rect('mContent');
  if (!stable || !content || Number(stable[2]) !== width || Number(stable[3]) !== height ||
      content[1] !== stable[1] || content[2] !== stable[2] || Number(content[3]) > height ||
      Number(content[3]) <= Number(stable[1])) return;
  const top = Number(stable[1]);
  if (top > 0 && top < width / 4) return top;
}

// Start independent, read-only probes together. Verify them only against
// the live Appium observation that was read alongside these reports.
export async function visualWindowProbe(adapter: AndroidAdapter) {
  const dump = adapter.shell(['dumpsys', 'window'], 4000).catch(() => '');
  const [state, windows, editor] = await Promise.all([
    adapter.screen.getLockState(dump).catch(() => undefined),
    dump,
    adapter.shell(['dumpsys', 'input_method'], 4000).catch(() => ''),
  ]);
  return (app: string, activity: string, display?: Display) => {
    if (state?.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
    if (state?.power !== 'awake' || state.lock !== 'unlocked') throw Error('DEVICE_LOCKED');
    const identity = focusedWindow(windows, app, activity);
    checkEditor(editor, app);
    return { identity, statusBarHeight: display && statusBarHeight(windows, display) };
  };
}

export function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string): Promise<string>;
export function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string, display: Display):
  Promise<{ identity: string; statusBarHeight: number | undefined }>;
export async function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string, display?: Display) {
  const result = (await visualWindowProbe(adapter))(app, activity, display);
  return display ? result : result.identity;
}
