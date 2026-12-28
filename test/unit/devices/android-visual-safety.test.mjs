import test from 'node:test';
import assert from 'node:assert/strict';
import { checkVisualWindow } from '../../../dist/devices/android/visual-safety.js';

const app = 'example.chat', activity = '.Search';
const windows = [
  '  mCurrentFocus=Window{abc u0 example.chat/example.chat.Search}',
  '  Window #10 Window{abc u0 example.chat/example.chat.Search}:',
  '    mDisplayId=0',
  '    mAttrs={(0,0)(fillxfill) sim={adjust=nothing} ty=BASE_APPLICATION',
  '      fl=LAYOUT_IN_SCREEN SPLIT_TOUCH HARDWARE_ACCELERATED',
  '      vsysui=LAYOUT_STABLE}',
  '    isVisible=true',
  '  Window #11 Window{def u0 example.chat/example.chat.Search}:',
  '    mAttrs={fl=SECURE}',
].join('\r\n');
const editor = [
  '  mInputShown=true',
  '  mInputEditorInfo:',
  '    inputType=0x90001 imeOptions=0x12000003',
  '    hintText=Search label=null',
  '    packageName=example.chat fieldId=123 fieldName=null',
  '  StartInput History:',
  '    inputType=0x81 hintText=Password',
].join('\r\n');
const awake = { power: 'awake', lock: 'unlocked' };
function check(windowDump = windows, input = editor, state = awake, name = activity, display) {
  return checkVisualWindow({
    screen: { async getLockState() { return state; } },
    async shell(args) {
      if (args.join(' ') === 'dumpsys window') return windowDump;
      if (args.join(' ') === 'dumpsys input_method') return input;
      throw Error('Unexpected command');
    },
  }, app, name, display);
}

function rejectsProbe(result, code, detail) {
  return assert.rejects(result, { message: code + ': ANDROID_VISUAL_' + detail });
}

test('Android ignores the last ANR snapshot but still requires a unique, unprotected live window', async () => {
  const display = 'WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)\r\n';
  const history = 'WINDOW MANAGER LAST ANR (dumpsys window lastanr)\r\n' +
    windows + '\r\n' + display + '  mCurrentFocus=Window{aaa u0 installer/.Install}\r\n';
  const live = 'WINDOW MANAGER POLICY STATE (dumpsys window policy)\r\n' + display;
  assert.equal(await check(history + live + windows), await check());
  await rejectsProbe(check(history), 'OBSERVATION_INCOMPLETE', 'WINDOW_DUMP_UNAVAILABLE');
  await rejectsProbe(check(history + live), 'OBSERVATION_INCOMPLETE', 'FOCUS_UNAVAILABLE');
  await rejectsProbe(check(history + live + windows + '\nmCurrentFocus=Unknown'), 'OBSERVATION_INCOMPLETE', 'FOCUS_AMBIGUOUS');
  await rejectsProbe(check(history + live + windows.replace('SPLIT_TOUCH', 'SECURE')),
    'SENSITIVE_OR_BLOCKED_SCREEN', 'WINDOW_SECURE');
});

test('only matching system status bar and display insets identify an excluded strip', async () => {
  const evidence = [
    '    mStable=[0,102][1080,2310]',
    '    mContent=[0,102][1080,2310]',
    '    mStatusBar=Window{5cc3f05 u0 StatusBar} isStatusBarKeyguard=false',
  ].join('\r\n');
  const display = { width: 1080, height: 2310, rotation: 0 };
  const read = async (proof, geometry = display) =>
    (await check(proof + '\r\n' + windows, editor, awake, activity, geometry)).statusBarHeight;
  assert.equal(await read(evidence), 102);
  const overlay = windows.replace('LAYOUT_STABLE', 'LAYOUT_STABLE LAYOUT_FULLSCREEN') +
    '\n  Window #12 Window{5cc3f05 u0 StatusBar}:\n    isOnScreen=true\n    isVisible=true';
  const mask = async report => {
    const view = await check(evidence + '\n' + report, editor, awake, activity, display);
    return view.recognitionStatusBarHeight ?? view.statusBarHeight;
  };
  assert.equal(await mask(overlay), 102);
  assert.equal(await mask(overlay.replace('isOnScreen=true', 'isOnScreen=false')), 0);
  assert.equal(await mask(overlay.replace('LAYOUT_STABLE', 'FULLSCREEN')), 0);
  const withKeyboard = evidence.replace('mContent=[0,102][1080,2310]', 'mContent=[0,102][1080,1326]');
  assert.equal(await read(withKeyboard), 102);
  assert.equal(await read(withKeyboard.replace('1326', '2400')), undefined);
  assert.equal(await read(withKeyboard.replace('1326', '102')), undefined);
  assert.equal(await read(evidence.replaceAll(',102]', ',77]')), 77);
  for (const invalid of ['', evidence.replace('mContent=', 'mOther='), evidence.replace('mStatusBar=', 'mOther='),
    evidence.replace('Keyguard=false', 'Keyguard=true'), evidence.replace('102', '96'),
    evidence.replaceAll('102', '0'), evidence.replaceAll('102', '1000'),
    evidence + '\nmStable=[0,102][1080,2310]', evidence + '\nmStatusBar=null'])
    assert.equal(await read(invalid), undefined);
  for (const geometry of [{ width: 720 }, { height: 2240 }, { rotation: 90 }])
    assert.equal(await read(evidence, { ...display, ...geometry }), undefined);
});

test('recognition accepts only visible primary-display status bar sources on an upright app', async () => {
  const display = { width: 1080, height: 2310, rotation: 0 };
  const source = '    InsetsSource id=6 type=statusBars frame=[0,0][1080,77] visible=true flags= sideHint=TOP';
  const proof = '  Display: mDisplayId=0\r\n  DisplayFrames w=1080 h=2310 r=ROTATION_0\r\n  InsetsState:\r\n' + source;
  const read = (evidence, window = windows, geometry = display) =>
    check(evidence + '\r\n' + window, editor, awake, activity, geometry);
  const verified = await read(proof);
  assert.equal(verified.recognitionStatusBarHeight, 77);
  assert.equal(verified.statusBarHeight, undefined);
  assert.equal((await read(proof.replace('statusBars', 'ITYPE_STATUS_BAR'))).recognitionStatusBarHeight, 77);
  for (const invalid of [proof.replace('visible=true', 'visible=false'), proof.replace('visible=true', ''),
    proof.replace('1080,77', '720,77'), proof.replace('1080,77', '1080,300'), proof.replace('TOP', 'RIGHT'),
    proof.replace('mDisplayId=0', 'mDisplayId=1'), proof.replace('w=1080', 'w=720'), proof.replace('ROTATION_0', '1'),
    proof + ' visible=false', proof + ' frame=[0,0][1080,90]', proof + '\nmStatusBar=null',
    proof + '\n' + source, proof + '\n' + proof])
    assert.equal((await read(invalid)).recognitionStatusBarHeight, 0);
  for (const flag of ['FULLSCREEN', 'FLAG_FULLSCREEN', '0x400'])
    assert.equal((await read(proof, windows.replace('LAYOUT_IN_SCREEN SPLIT_TOUCH HARDWARE_ACCELERATED', flag)))
      .recognitionStatusBarHeight, 0);
  assert.equal((await read(proof, windows, { ...display, rotation: 180 })).recognitionStatusBarHeight, 0);
  const legacy = '\nmStable=[0,102][1080,2310]\nmContent=[0,102][1080,2310]\n' +
    'mStatusBar=Window{5cc3f05 u0 StatusBar} isStatusBarKeyguard=false';
  const conflict = await read(proof + legacy);
  assert.equal(conflict.recognitionStatusBarHeight, 0);
  assert.equal(conflict.statusBarHeight, 102);
});

test('the bottom app edge needs matching current and stable frames on the same display', async () => {
  const evidence = [
    'mUnrestricted=[0,0][1080,2310]',
    'mStable=[0,102][1080,2262]',
    'mContent=[0,102][1080,2262]',
    'mStatusBar=Window{5cc3f05 u0 StatusBar} isStatusBarKeyguard=false',
    'mNavigationBar=Window{876fed u0 NavigationBar0}',
  ].join('\n');
  const display = { width: 1080, height: 2310, rotation: 0 };
  const read = proof => check(proof + '\n' + windows, 'mInputShown=false', awake, activity, display);
  const verified = await read(evidence);
  assert.equal(verified.statusBarHeight, 102);
  assert.equal(verified.contentBottom, 2262);
  const keyboard = await read(evidence.replace('mContent=[0,102][1080,2262]', 'mContent=[0,102][1080,1326]'));
  assert.equal(keyboard.statusBarHeight, 102);
  assert.equal(keyboard.contentBottom, undefined);
  assert.equal((await read(evidence.replace('[1080,2310]', '[1079,2310]'))).contentBottom, undefined);
  const overlay = await read(evidence.replaceAll('2262', '2310'));
  assert.equal(overlay.statusBarHeight, 102);
  assert.equal(overlay.contentBottom, undefined);
});

test('visual fallback matches the foreground window instance across short and full activity names', async () => {
  const identity = await check();
  assert.equal(identity, await check(windows, 'mInputShown=false', awake, app + activity));
  assert.notEqual(identity, await check(windows.replaceAll('abc', 'aaa')));
  await rejectsProbe(check(windows, editor, awake, '.Other'), 'STALE_OBSERVATION', 'FOCUS_CHANGED');
  await rejectsProbe(check(windows.replaceAll('example.chat/', 'example.other/')), 'STALE_OBSERVATION', 'FOCUS_CHANGED');
});

test('a hidden keyboard alone does not rule out a focused editor on a moving screen', async () => {
  const inactive = async input => (await check(windows, input, awake, activity,
    { width: 1080, height: 2310, rotation: 0 })).editorInactive;
  const hidden = editor.replace('mInputShown=true', 'mInputShown=false');
  assert.equal(await inactive(editor), false);
  assert.equal(await inactive(hidden), false);
  assert.equal(await inactive(hidden.replace('0x90001', '0x0')), true);
  assert.equal(await inactive('mInputShown=false'), true);
  assert.equal(await inactive(hidden + '\n  mCurrentTextBoxAttribute:\n    inputType=0x0\n    packageName=example.chat'), false);
});

test('visual fallback requires a known awake, unlocked device', async () => {
  for (const state of [{ ...awake, power: 'asleep' }, { power: 'unknown', lock: 'swipe' }])
    await rejectsProbe(check(windows, editor, state), 'DEVICE_LOCKED', 'DEVICE_LOCKED');
  for (const state of [null, { ...awake, power: 'unknown' }, { ...awake, lock: 'unknown' }])
    await rejectsProbe(check(windows, editor, state), 'OBSERVATION_INCOMPLETE', 'LOCK_STATE_UNVERIFIED');
  await rejectsProbe(check(windows, editor, { power: 'unknown', lock: 'authentication' }),
    'DEVICE_AUTH_REQUIRED', 'AUTH_REQUIRED');
});

test('visual fallback distinguishes incomplete inspection from a confirmed secure window', async () => {
  const old = windows.replace('mAttrs={', 'mAttrs=WM.LayoutParams{')
    .replace('LAYOUT_IN_SCREEN SPLIT_TOUCH HARDWARE_ACCELERATED', '#81810100');
  assert.equal(await check(old), await check());
  for (const [dump, detail] of [
    ['', 'WINDOW_DUMP_UNAVAILABLE'],
    [windows + '\n' + windows, 'FOCUS_AMBIGUOUS'],
    [windows + '\nmCurrentFocus=Unknown', 'FOCUS_AMBIGUOUS'],
    [windows.replace('mCurrentFocus=', 'mLastFocus='), 'FOCUS_UNAVAILABLE'],
    [windows.replace('Window #10 Window{abc', 'Window #10 Window{abc1'), 'WINDOW_ENTRY_UNAVAILABLE'],
    [windows.replace('fl=', 'pfl='), 'WINDOW_FLAGS_UNAVAILABLE'],
    [windows.replace('SPLIT_TOUCH', '?'), 'WINDOW_FLAGS_UNRECOGNIZED'],
    [windows.replace('isVisible=true', 'isVisible=false'), 'WINDOW_NOT_VISIBLE'],
  ]) await rejectsProbe(check(dump), 'OBSERVATION_INCOMPLETE', detail);
  assert.equal(await check(windows + '\nmCurrentFocus=null'), await check());
  for (const dump of [windows.replace('SPLIT_TOUCH', 'SECURE'), windows.replace('SPLIT_TOUCH', 'FLAG_SECURE'),
    old.replace('#81810100', '#81812100'), old.replace('#81810100', '0x2000')])
    await rejectsProbe(check(dump, ''), 'SENSITIVE_OR_BLOCKED_SCREEN', 'WINDOW_SECURE');
});

test('a retained input view is harmless only when the IME window is confirmed hidden and editors are safe', async () => {
  const hidden = [
    '  mInputShown=false mServedInputConnectionWrapper=null',
    '  mCurrentTextBoxAttribute:',
    '    inputType=0x0',
    '    packageName=example.chat',
    '  mDecorViewVisible=false mInputStarted=true mInputViewStarted=false',
    '  mIsInputViewShown=true',
    '  mInputEditorInfo:',
    '    inputType=0x0',
    '    packageName=example.chat',
  ].join('\r\n');
  assert.equal(await check(windows, hidden), await check());
  for (const [dump, detail] of [
    [hidden.replace('mInputShown=false', 'mInputShown=true'), 'EDITOR_STATE_UNVERIFIED'],
    [hidden.replace('mInputViewStarted=false', 'mInputViewStarted=true'), 'EDITOR_STATE_UNVERIFIED'],
    [hidden.replace('mDecorViewVisible=false', ''), 'EDITOR_STATE_UNVERIFIED'],
    [hidden.replace('mDecorViewVisible=false', 'mDecorViewVisible=true'), 'EDITOR_STATE_UNVERIFIED'],
    [hidden + '\nmDecorViewVisible=true', 'IME_STATE_UNVERIFIED'],
    [hidden.replace('example.chat', 'other.app'), 'EDITOR_OWNER_UNVERIFIED'],
  ]) await rejectsProbe(check(windows, dump), 'OBSERVATION_INCOMPLETE', detail);
  await rejectsProbe(check(windows, hidden.replace('0x0', '0x81')), 'SENSITIVE_OR_BLOCKED_SCREEN', 'EDITOR_PASSWORD');
  await rejectsProbe(check(windows, hidden + '\n    hintText=验证码'), 'SENSITIVE_OR_BLOCKED_SCREEN', 'EDITOR_SENSITIVE_LABEL');
});

test('visual fallback preserves password and sensitive editor evidence when other checks are incomplete', async () => {
  for (const [dump, detail] of [
    ['', 'IME_DUMP_UNAVAILABLE'],
    ['mInputShown=true', 'EDITOR_INFO_MISSING'],
    ['mInputShown=false mInputStarted=true', 'EDITOR_INFO_MISSING'],
    [editor.replace('example.chat', 'other.app'), 'EDITOR_OWNER_UNVERIFIED'],
    [editor.replace('0x90001', 'unknown'), 'EDITOR_TYPE_UNRECOGNIZED'],
    [editor.replace('0x90001', '0x0'), 'EDITOR_STATE_UNVERIFIED'],
  ]) await rejectsProbe(check(windows, dump), 'OBSERVATION_INCOMPLETE', detail);
  for (const dump of [editor.replace('Search', '验证码'), editor.replace('fieldName=null', 'fieldName=loginOTPInput')])
    await rejectsProbe(check(windows, dump), 'SENSITIVE_OR_BLOCKED_SCREEN', 'EDITOR_SENSITIVE_LABEL');
  for (const dump of [
    editor.replace('0x90001', '0x12').replace('mInputShown=true', 'mInputShown=false'),
    ...['0x81', '0x91', '0xe1', '0x80012'].map(type => editor.replace('0x90001', type)),
    editor.replace('example.chat', 'other.app') + '\n  mCurrentTextBoxAttribute:\n    inputType=0x81\n    packageName=example.chat',
    editor.replace('mInputShown=true', '').replace('0x90001', '0x81'),
  ]) await rejectsProbe(check('', dump), 'SENSITIVE_OR_BLOCKED_SCREEN', 'EDITOR_PASSWORD');
});
