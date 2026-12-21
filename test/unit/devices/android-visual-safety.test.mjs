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

test('visual fallback matches the foreground window instance across short and full activity names', async () => {
  const identity = await check();
  assert.equal(identity, await check(windows, 'mInputShown=false', awake, app + activity));
  assert.notEqual(identity, await check(windows.replaceAll('abc', 'aaa')));
  await assert.rejects(check(windows, editor, awake, '.Other'), /STALE_OBSERVATION/);
  await assert.rejects(check(windows.replaceAll('example.chat/', 'example.other/')), /STALE_OBSERVATION/);
});

test('visual fallback requires a known awake, unlocked device', async () => {
  for (const state of [{ ...awake, power: 'asleep' }, { ...awake, lock: 'swipe' },
    { ...awake, power: 'unknown' }, { ...awake, lock: 'unknown' }])
    await assert.rejects(check(windows, editor, state), /DEVICE_LOCKED/);
  await assert.rejects(check(windows, editor, { ...awake, lock: 'authentication' }), /DEVICE_AUTH_REQUIRED/);
});

test('visual fallback rejects secure, missing and ambiguous foreground window information', async () => {
  const old = windows.replace('mAttrs={', 'mAttrs=WM.LayoutParams{')
    .replace('LAYOUT_IN_SCREEN SPLIT_TOUCH HARDWARE_ACCELERATED', '#81810100');
  assert.equal(await check(old), await check());
  for (const dump of ['', windows + '\n' + windows, windows.replace('mCurrentFocus=', 'mLastFocus='),
    windows.replace('Window #10 Window{abc', 'Window #10 Window{abc1'),
    windows.replace('fl=', 'pfl='), windows.replace('isVisible=true', 'isVisible=false'),
    windows.replace('SPLIT_TOUCH', 'SECURE'), windows.replace('SPLIT_TOUCH', 'FLAG_SECURE'),
    old.replace('#81810100', '#81812100'), old.replace('#81810100', '0x2000')])
    await assert.rejects(check(dump), /SENSITIVE_OR_BLOCKED_SCREEN/);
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
  for (const dump of [
    hidden.replace('mInputShown=false', 'mInputShown=true'),
    hidden.replace('mInputViewStarted=false', 'mInputViewStarted=true'),
    hidden.replace('mDecorViewVisible=false', ''),
    hidden.replace('mDecorViewVisible=false', 'mDecorViewVisible=true'),
    hidden + '\nmDecorViewVisible=true',
    hidden.replace('example.chat', 'other.app'),
    hidden.replace('0x0', '0x81'),
    hidden + '\n    hintText=验证码',
  ]) await assert.rejects(check(windows, dump), /SENSITIVE_OR_BLOCKED_SCREEN/);
});

test('visual fallback rejects ambiguous, sensitive or password editors, even with the keyboard hidden', async () => {
  for (const dump of ['', 'mInputShown=true', 'mInputShown=false mInputStarted=true',
    editor.replace('example.chat', 'other.app'), editor.replace('Search', '验证码'),
    editor.replace('fieldName=null', 'fieldName=loginOTPInput'),
    editor.replace('0x90001', '0x12').replace('mInputShown=true', 'mInputShown=false'),
    ...['0x81', '0x91', '0xe1', '0x80012', '0x0', 'unknown'].map(type => editor.replace('0x90001', type)),
    editor + '\n  mCurrentTextBoxAttribute:\n    inputType=0x81\n    packageName=example.chat'])
    await assert.rejects(check(windows, dump), /SENSITIVE_OR_BLOCKED_SCREEN/);
});
