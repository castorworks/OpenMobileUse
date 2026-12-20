import test from 'node:test';
import assert from 'node:assert/strict';
import { androidEditor, androidFocusedInput } from '../../../dist/devices/android/focused-input.js';
import { androidEditorTarget } from '../../../dist/devices/android/editor-target.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';

const view = { app: 'example.chat', window: '.Chat', width: 1080, height: 2310, rotation: 0, controls: [] };
const dump = (cursor = 0, shown = true) => [
  '  mCurFocusedWindow=android.os.BinderProxy@abc softInputMode=STATE_UNSPECIFIED',
  '  mInputShown=' + shown,
  '  mServedView=example.widget.CustomEditText{frame VFED..CL. .F...... 0,0-280,120',
  '  mServedInputConnectionWrapper=ControlledInputConnectionWrapper{connection=example}',
  '  mCursorSelStart=' + cursor + ' mCursorSelEnd=' + cursor,
  '  mInputStarted=true mInputViewStarted=' + shown,
  '  mInputEditorInfo:',
  '    inputType=0x90001 imeOptions=0x12000003',
  '    initialSelStart=0 initialSelEnd=0',
  '    hintText=Search',
  '    packageName=example.chat fieldId=16909366 fieldName=null',
].join('\r\n');

test('IME observation only accepts a live non-secret text field in the current app', () => {
  const current = androidEditor(dump(), view);
  assert.equal(current.cursor, 0);
  assert.equal(current.fieldId, '16909366');
  for (const source of [dump(0, false), dump().replace('example.chat', 'different.app'),
    dump().replace('0x90001', '0x81'), dump().replace('0x90001', '0x12'),
    dump().replace('0x90001', '0x0'), dump().replace('Search', '验证码'),
    dump().replace('mCursorSelEnd=0', 'mCursorSelEnd=1'), dump().replace('mInputEditorInfo:', 'history:')])
    assert.equal(androidEditor(source, view), undefined);
  assert.equal(androidEditor(dump(4, false), view, true).cursor, 4);
});

test('Android activity geometry resolves one visible nested field, excluding hidden or ambiguous fields', () => {
  const field = '          example.widget.MMEditText{a VFED..CL. ......I. 10,20-702,120 #7f0a0f9b app:id/box}';
  const layout = [
    '  ACTIVITY example.chat/.Chat 5d380c6 pid=7480',
    '    View Hierarchy:',
    '      DecorView@4dac16d[Chat]',
    '        android.widget.FrameLayout{b V.E...... ........ 0,0-1080,2310}',
    '          android.widget.LinearLayout{c V.E...... ........ 130,2000-1000,2310}',
    '  ' + field,
  ].join('\n');
  assert.deepEqual(androidEditorTarget(layout, view), {
    id: '7f0a0f9b', window: '.Chat', point: { x: 486 / 1080, y: 2070 / 2310 },
  });
  for (const bad of [layout.replace('example.chat/', 'other/'), layout.replace('/.Chat', '/.Main'),
    layout.replace('c V.E', 'c G.E'), layout + '\n' + field, layout.replace('1080,2310', '1080,1800')])
    assert.equal(androidEditorTarget(bad, view), undefined);
});

test('portable Android input replay commits one Unicode string and verifies cursor even after IME hides', async () => {
  const text = '蓝牙abc🙂';
  let cursor = 0;
  const calls = [];
  const adapter = {
    async shell(args) {
      if (args[0] === 'dumpsys') return dump(cursor, !cursor);
      if (args[1] === 'list') return 'vendor.keyboard/.IME';
      calls.push(args);
    },
    device: { async checkLock() {}, async foregroundApp() { return view.app; } },
    session: {
      dispatch: async (kind, run) => { assert.equal(kind, 'input'); await run(); },
      mobile: async (name, args) => { calls.push([name, args]); cursor = args.text.length; return true; },
    },
  };
  const device = { focusedInput: androidFocusedInput(adapter), snapshot: async () => view };
  const signal = new AbortController().signal;
  const editor = await device.focusedInput.read(view, signal);
  await assert.rejects(device.focusedInput.insert(view, { ...editor, identity: 'changed' }, text, signal), /STALE_OBSERVATION/);
  assert.deepEqual(calls, []);
  const command = { action: 'inputFocused', inApp: view.app, window: view.window, fieldId: editor.fieldId,
    inputType: editor.inputType, cursor: 0, text };
  const script = await compileScript({ steps: [command] }, 'android');
  const result = await executeRound(device, 'android:phone', { script }, signal);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(calls, [['type', { text }], ['ime', 'disable', 'io.appium.settings/.UnicodeIME']]);
  for (const change of [{ text: 'hi\n' }, { cursor: -1 }, { inApp: undefined }, { fieldId: 'x' }])
    await assert.rejects(compileScript({ steps: [{ ...command, ...change }] }, 'android'), /INVALID_SCRIPT_STEP/);
  await assert.rejects(compileScript({ steps: [command] }, 'ios'), /INVALID_SCRIPT_STEP/);
});
