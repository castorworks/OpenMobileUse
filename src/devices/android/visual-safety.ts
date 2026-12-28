import { sensitiveText } from '../../execution/field-safety.js';
import type { View } from '../types.js';
import type { AndroidAdapter } from './adapter.js';
import { androidKeyboardState } from './screen.js';

type Evidence<T> = { value: T } | { missing: string };

function incomplete(detail: string): never {
  throw Error('OBSERVATION_INCOMPLETE: ANDROID_VISUAL_' + detail);
}

function protectedScreen(detail: string): never {
  throw Error('SENSITIVE_OR_BLOCKED_SCREEN: ANDROID_VISUAL_' + detail);
}

function sensitive(value: string) {
  return sensitiveText.test(value.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replaceAll('_', ' '));
}

function focusedWindow(dump: string, app: string, activity: string): Evidence<string> & { fullscreen?: boolean } {
  if (!dump.trim()) return { missing: 'WINDOW_DUMP_UNAVAILABLE' };
  const focus = [...dump.matchAll(/^[ \t]*mCurrentFocus=([^\r\n]*)$/gm)]
    .map(([, value]) => value.trim()).filter(value => value && value !== 'null');
  if (!focus.length) return { missing: 'FOCUS_UNAVAILABLE' };
  if (focus.length !== 1) return { missing: 'FOCUS_AMBIGUOUS' };
  const title = focus[0];
  const component = /^Window\{([\da-f]+) (u\d+) ([\w.]+)\/([\w.$]+)\}$/i.exec(title);
  if (!component) return { missing: 'FOCUS_UNRECOGNIZED' };
  const full = (name: string) => name.startsWith('.') ? app + name : name;
  if (component[3] !== app || full(component[4]) !== full(activity))
    throw Error('STALE_OBSERVATION: ANDROID_VISUAL_FOCUS_CHANGED');
  if (app === 'com.android.systemui') protectedScreen('SYSTEM_UI');
  if (sensitive(activity)) protectedScreen('SENSITIVE_ACTIVITY');

  // The same activity may have several windows. Only the focused instance's
  // LayoutParams can establish whether its content is protected.
  const entries = dump.split(/^[ \t]*Window #\d+ /m).slice(1).filter(row => row.startsWith(title + ':'));
  if (!entries.length) return { missing: 'WINDOW_ENTRY_UNAVAILABLE' };
  const params = entries.flatMap(entry =>
    [...entry.matchAll(/\bmAttrs=(?:WM\.LayoutParams)?\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map(([, value]) => value));
  const flags = params.flatMap(params => [...params.matchAll(/\bfl=([^\r\n]+)/g)].map(([, value]) => value.trim()));
  // Older Android versions print the bit mask. FLAG_SECURE is 0x2000.
  const windowFlags = flags.map(value => ({ value, mask: /^(?:#|0x)([\da-f]{1,8})\b/i.exec(value) }));
  if (windowFlags.some(({ value, mask }) => /\b(?:FLAG_)?SECURE\b/.test(value) ||
    (mask && (parseInt(mask[1], 16) & 0x2000)))) protectedScreen('WINDOW_SECURE');
  if (entries.length !== 1) return { missing: 'WINDOW_ENTRY_AMBIGUOUS' };
  if (/\bmDisplayId=(?!0\b)/.test(entries[0])) return { missing: 'WINDOW_NOT_PRIMARY' };
  if (/\b(?:isOnScreen|isVisible|mHasSurface)=false\b/.test(entries[0])) return { missing: 'WINDOW_NOT_VISIBLE' };
  if (!windowFlags[0]?.value) return { missing: 'WINDOW_FLAGS_UNAVAILABLE' };
  if (windowFlags.length !== 1) return { missing: 'WINDOW_FLAGS_AMBIGUOUS' };
  const { value, mask } = windowFlags[0];
  if (!mask && !/^[A-Z][A-Z_\d ]*$/.test(value)) return { missing: 'WINDOW_FLAGS_UNRECOGNIZED' };
  // LAYOUT_FULLSCREEN also occurs with a visible bar over the wallpaper.
  const fullscreen = /\b(?:FLAG_)?FULLSCREEN\b/.test(params[0]) ||
    !!(mask && (parseInt(mask[1], 16) & 0x400));
  return { value: title, fullscreen };
}

function checkEditor(dump: string, app: string): Evidence<boolean> {
  if (!dump.trim()) return { missing: 'IME_DUMP_UNAVAILABLE' };
  const keyboard = androidKeyboardState(dump);
  // The dump includes old editor history. Inspect only current EditorInfo
  // sections, including a focused field whose keyboard was just hidden.
  const lines = dump.split(/\r?\n/);
  let uncertain: string | undefined;
  let found = false;
  let editing = false;
  for (const [i, line] of lines.entries()) {
    if (!/^\s*(?:mInputEditorInfo|mCurrentTextBoxAttribute|mCurEditorInfo|mCurrentEditorInfo|mCurAttribute):\s*$/.test(line))
      continue;
    const fields = [];
    for (let j = i + 1; j < lines.length && lines[j].search(/\S/) > line.search(/\S/); j++) fields.push(lines[j]);
    const info = fields.join('\n');
    if (keyboard?.hidden && info.trim() === 'null') continue;
    const types = [...info.matchAll(/^\s*inputType=(\S+)/gm)].map(([, value]) => Number(value));
    const owners = [...info.matchAll(/^\s*packageName=(\S+)/gm)].map(([, value]) => value);
    // Password, visible password, web password and numeric PIN variations.
    if (types.some(type => Number.isSafeInteger(type) && type >= 0 && type <= 0xffffffff &&
      [0x81, 0x91, 0xe1, 0x12].includes(type & 0xfff))) protectedScreen('EDITOR_PASSWORD');
    if (fields.some(field => /\b(?:hintText|fieldName|label)=/.test(field) && sensitive(field)))
      protectedScreen('EDITOR_SENSITIVE_LABEL');
    const type = types[0];
    if (owners.length !== 1 || owners[0] !== app) uncertain ??= 'EDITOR_OWNER_UNVERIFIED';
    if (types.length !== 1 || !Number.isSafeInteger(type) || type < 0 || type > 0xffffffff ||
      (type !== 0 && ![1, 2, 3, 4].includes(type & 15))) uncertain ??= 'EDITOR_TYPE_UNRECOGNIZED';
    if (type === 0 && !keyboard?.hidden) uncertain ??= 'EDITOR_STATE_UNVERIFIED';
    if (type !== 0) editing = true;
    found = true;
  }
  if (!keyboard) return { missing: 'IME_STATE_UNVERIFIED' };
  if (uncertain) return { missing: uncertain };
  if (!found && (!keyboard.hidden || /\bmInputStarted=true\b/.test(dump))) return { missing: 'EDITOR_INFO_MISSING' };
  return { value: keyboard.hidden && !editing };
}

type Display = Pick<View, 'width' | 'height' | 'rotation'>;
type ContentInsets = { statusBarHeight?: number; contentBottom?: number; recognitionStatusBarHeight?: number };

// Newer WindowManager reports include a live status bar source. Its visible
// bounds may guide recognition only, never the fingerprint or gesture guard.
// A contradictory source overrides even a legacy inset with a zero mask.
function recognitionInset(dump: string, { width, height, rotation }: Display, legacy?: number) {
  const statusBar = /^[ \t]*InsetsSource\b.*\btype=(?:statusBars|ITYPE_STATUS_BAR)\b/m;
  // Older devices can retain mStable even while the bar is disappearing.
  const bars = dump.split(/^[ \t]*Window #\d+ /m).slice(1)
    .filter(entry => /^Window\{[\da-f]+ u\d+ StatusBar\}:/i.test(entry));
  if (bars.length > 1 || (bars.length && /\b(?:isOnScreen|isVisible|mHasSurface|mPolicyVisibility)=false\b/.test(bars[0])))
    return 0;
  if (!statusBar.test(dump)) return;
  if (rotation !== 0 || width >= height ||
      /^[ \t]*mStatusBar=(?:null\b|.*\bisStatusBarKeyguard=true\b)/m.test(dump)) return 0;
  const [primary, other] = dump.split(/^(?=[ \t]*(?:Display: mDisplayId=|Window #\d+ |WINDOW MANAGER ))/m)
    .filter(section => /^[ \t]*Display: mDisplayId=0\b/.test(section));
  if (!primary || other) return 0;
  const frames = [...primary.matchAll(/^[ \t]*DisplayFrames\s+w=(\d+)\s+h=(\d+)\s+r=(?:ROTATION_)?(\d+)\b/gm)];
  if (frames.length !== 1 || Number(frames[0][1]) !== width || Number(frames[0][2]) !== height ||
      Number(frames[0][3]) !== 0) return 0;
  const [source, duplicate] = primary.split(/\r?\n/).filter(line => statusBar.test(line));
  if (!source || duplicate) return 0;
  const fields = source.trim().split(/\s+/);
  if (!fields.includes('visible=true') || /\bsideHint=(?!TOP\b)/.test(source) ||
      ['type=', 'frame=', 'visible='].some(key => fields.filter(field => field.startsWith(key)).length !== 1)) return 0;
  const frame = /\bframe=\[0,0\]\[(\d+),(\d+)\](?=\s|$)/.exec(source);
  if (!frame || Number(frame[1]) !== width) return 0;
  const top = Number(frame[2]);
  return top > 0 && top < width / 4 && (legacy === undefined || top === legacy) ? top : 0;
}

// DisplayFrames reports the area left for app content. A stable inset on its
// own can outlive a hidden bar, or belong to a different display.
function contentInsets(dump: string, { width, height, rotation }: Display): ContentInsets {
  if (rotation !== 0 || width >= height) return {};
  const lines = dump.split(/\r?\n/).map(line => line.trim());
  const unique = (key: string) => {
    const matches = lines.filter(line => line.startsWith(key + '='));
    return matches.length === 1 ? matches[0].slice(key.length + 1) : undefined;
  };
  if (!/^Window\{[\da-f]+ u\d+ StatusBar\}\s+isStatusBarKeyguard=false$/i.test(unique('mStatusBar') ?? '')) return {};
  const rect = (key: string) => /^\[0,(\d+)\]\[(\d+),(\d+)\]$/.exec(unique(key) ?? '');
  const stable = rect('mStable'), content = rect('mContent');
  if (!stable || !content || Number(stable[2]) !== width || content[1] !== stable[1] || content[2] !== stable[2]) return {};
  const top = Number(stable[1]), stableBottom = Number(stable[3]), bottom = Number(content[3]);
  if (top <= 0 || top >= width / 4 || stableBottom <= top || stableBottom > height || bottom <= top || bottom > height)
    return {};
  if ((stableBottom < height || lines.some(line => line.startsWith('mUnrestricted='))) &&
      unique('mUnrestricted') !== `[0,0][${width},${height}]`) return {};
  // An IME or a transient bar may change the current bottom without moving the
  // status bar. Only use the bottom when both frame reports agree.
  const transientNavigation = stableBottom === height && lines.some(line =>
    line.startsWith('mNavigationBar=') && line !== 'mNavigationBar=null');
  return { statusBarHeight: top, contentBottom: bottom === stableBottom && !transientNavigation ? bottom : undefined };
}

// Some WindowManager builds prepend the last ANR, including a complete
// historical display and window list. Only the policy section starts live
// data again. Never pick a focus from an unbounded or truncated ANR dump.
function currentWindowReport(dump: string) {
  const history = /^WINDOW MANAGER LAST ANR \(dumpsys window lastanr\)[ \t]*$/m.exec(dump);
  if (!history) return dump;
  const suffix = dump.slice(history.index + history[0].length);
  const policy = /^WINDOW MANAGER POLICY STATE \(dumpsys window policy\)[ \t]*$/m.exec(suffix);
  return policy ? dump.slice(0, history.index) + suffix.slice(policy.index) : '';
}

// Start independent, read-only probes together. Verify them only against
// the live Appium observation that was read alongside these reports.
export async function visualWindowProbe(adapter: AndroidAdapter) {
  const dump = adapter.shell(['dumpsys', 'window'], 4000).then(currentWindowReport).catch(() => '');
  const [state, windows, editor] = await Promise.all([
    adapter.screen.getLockState(dump).catch(() => undefined),
    dump,
    adapter.shell(['dumpsys', 'input_method'], 4000).catch(() => ''),
  ]);
  return (app: string, activity: string, display?: Display) => {
    if (state?.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED: ANDROID_VISUAL_AUTH_REQUIRED');
    if (state?.power === 'asleep' || state?.lock === 'swipe') throw Error('DEVICE_LOCKED: ANDROID_VISUAL_DEVICE_LOCKED');
    const window = focusedWindow(windows, app, activity);
    const input = checkEditor(editor, app);
    // Check both reports for protection signals before retrying an incomplete read.
    if (state?.power !== 'awake' || state.lock !== 'unlocked') incomplete('LOCK_STATE_UNVERIFIED');
    if ('missing' in window) incomplete(window.missing);
    if ('missing' in input) incomplete(input.missing);
    const insets = display ? contentInsets(windows, display) : {};
    if (display) {
      const top = window.fullscreen ? 0 : recognitionInset(windows, display, insets.statusBarHeight);
      if (top !== undefined) insets.recognitionStatusBarHeight = top;
    }
    return { identity: window.value, ...insets, editorInactive: input.value };
  };
}

export function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string): Promise<string>;
export function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string, display: Display):
  Promise<{ identity: string; editorInactive: boolean } & ContentInsets>;
export async function checkVisualWindow(adapter: AndroidAdapter, app: string, activity: string, display?: Display) {
  const result = (await visualWindowProbe(adapter))(app, activity, display);
  return display ? result : result.identity;
}
