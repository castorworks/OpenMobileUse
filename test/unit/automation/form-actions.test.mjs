import assert from 'node:assert/strict';
import test from 'node:test';
import { harmonyView, xmlControls } from '../../../dist/perception/layout/native.js';
import { executeFormAction } from '../../../dist/execution/form-actions.js';
import { pointInView } from '../../../dist/execution/selectors.js';

const roles = {
  android: ['android.widget.CheckBox', 'android.widget.RadioButton', 'android.widget.Switch',
    'android.widget.EditText', 'android.widget.SeekBar', 'android.widget.Spinner', 'android.widget.CheckedTextView'],
  ios: ['XCUIElementTypeCheckBox', 'XCUIElementTypeRadioButton', 'XCUIElementTypeSwitch',
    'XCUIElementTypeTextField', 'XCUIElementTypeSlider', 'XCUIElementTypeButton', 'XCUIElementTypeMenuItem'],
  harmony: ['Checkbox', 'Radio', 'Toggle', 'TextInput', 'Slider', 'Select', 'MenuItem'],
};
const node = (role, fields = {}) => ({
  role, id: 'field', labels: ['项目'], enabled: true, secret: false, focused: false, editable: false,
  bounds: { x: 30, y: 100, width: 201, height: 40 }, ...fields,
});
const set = { kind: 'setChecked', label: '项目', checked: true };
const fill = { kind: 'fillField', label: '项目', text: '上海 Pudong' };
const slide = { kind: 'setSlider', label: '项目', percent: 75 };
const open = { kind: 'openPicker', label: '项目' };
const choose = { kind: 'chooseOption', label: '08:15' };

function fixture(controls, update) {
  const page = { app: 'example.forms', window: 'main', width: 400, height: 800, rotation: 0, controls };
  const actions = [];
  const device = {
    snapshot: async () => structuredClone(page),
    async perform(action, _view, target) {
      actions.push({ action, target });
      update?.(page, action, target);
    },
  };
  return { page, device, actions, run: (step, signal) => executeFormAction(step, structuredClone(page), device, signal) };
}

for (const [platform, [box, radio, toggle, field, slider, picker, option]] of Object.entries(roles)) {
  test(platform + ' sets checkable controls exactly once and skips satisfied states', async () => {
    for (const role of [box, radio, toggle]) {
      const f = fixture([node(role, { checked: false })], view => {
        view.controls[0].checked = !view.controls[0].checked;
      });
      await f.run(set);
      await f.run(set);
      assert.deepEqual(f.actions.map(c => c.action.kind), ['tap']);
      const clear = { ...set, checked: false };
      if (role === radio) {
        await assert.rejects(f.run(clear), /FORM_CONTROL_UNSUPPORTED/);
        assert.equal(f.actions.length, 1);
      } else {
        await f.run(clear);
        assert.equal(f.page.controls[0].checked, false);
      }
    }
  });

  test(platform + ' replaces a named field and verifies without sending another key', async () => {
    const f = fixture([node(field, { editable: true, value: '原值' })], (page, action) => {
      page.controls[0].value = action.text;
    });
    await f.run(fill);
    await f.run(fill);
    assert.deepEqual(f.actions.map(c => c.action), [
      { kind: 'input', selector: { id: 'field', role: field }, replace: true, text: fill.text },
    ]);
  });

  test(platform + ' uses the slider bounds and reads back its percentage', async () => {
    const f = fixture([node(slider, { value: '25%' })], page => { page.controls[0].value = '75%'; });
    await f.run(slide);
    await f.run(slide);
    assert.equal(f.actions.length, 1);
    const { action } = f.actions[0];
    assert.equal(action.kind, 'swipe');
    assert.deepEqual(pointInView(f.page, action.from), { x: 80, y: 120 });
    assert.deepEqual(pointInView(f.page, action.to), { x: 180, y: 120 });
  });

  test(platform + ' opens a picker and selects only its visible time entry', async () => {
    const f = fixture([node(picker)], (page, _action, target) => {
      page.controls = target.id === 'field'
        ? [node(option, { id: 'time', labels: ['08:15'] })]
        : [node(picker, { labels: ['项目', '08:15'] })];
    });
    await f.run(open);
    await f.run(choose);
    assert.deepEqual(f.actions.map(a => a.target.id), ['field', 'time']);
  });
}

test('ambiguous, hidden, disabled, sensitive and incompatible form controls are never touched', async () => {
  for (const [step, controls, reason] of [
    [set, [node('Checkbox'), node('Checkbox')], /AMBIGUOUS_ELEMENT/],
    [set, [node('Switch', { enabled: false })], /ELEMENT_DISABLED/],
    [set, [node('Switch')], /FORM_CONTROL_UNSUPPORTED/],
    [set, [node('Button', { checked: false })], /FORM_CONTROL_UNSUPPORTED/],
    [open, [node('Spinner'), node('Button', { id: 'send' })], /AMBIGUOUS_ELEMENT/],
    [choose, [node('Button', { labels: ['08:15'] })], /FORM_CONTROL_UNSUPPORTED/],
    [choose, [node('MenuItem', { labels: ['08:15:00'] })], /ELEMENT_NOT_FOUND/],
    [slide, [node('Slider')], /FORM_CONTROL_UNSUPPORTED/],
    [slide, [node('Slider', { value: '0.5' })], /FORM_CONTROL_UNSUPPORTED/],
    [slide, [node('Slider', { value: '75%', bounds: { x: 5, y: 5, width: 20, height: 200 } })], /FORM_CONTROL_UNSUPPORTED/],
    [fill, [node('TextInput', { editable: true, value: '', id: 'verificationCode' })], /SENSITIVE_OR_BLOCKED_SCREEN/],
    [fill, [node('TextInput', { editable: true, value: '', secret: true })], /SENSITIVE_OR_BLOCKED_SCREEN/],
    [fill, [node('TextInput', { editable: true })], /ORDINARY_EDITABLE_FIELD_REQUIRED/],
    [{ ...fill, text: 'abc\n' }, [node('TextInput', { editable: true, value: '' })], /INVALID_INPUT_TEXT/],
    [{ ...fill, text: 'abc\uE007' }, [node('TextInput', { editable: true, value: '' })], /INVALID_INPUT_TEXT/],
  ]) {
    const f = fixture(controls);
    await assert.rejects(f.run(step), reason);
    assert.equal(f.actions.length, 0);
  }
});

test('a duplicate caption is ignored only for a single editable target', async () => {
  const field = node('TextInput', { editable: true, value: '' });
  const f = fixture([node('Text', { id: 'caption' }), field], page => { page.controls[1].value = fill.text; });
  await f.run(fill);
  assert.equal(f.actions[0].target.id, 'field');
  f.page.controls.push(node('TextArea', { editable: true, value: '', id: 'other' }));
  await assert.rejects(f.run(fill), /AMBIGUOUS_ELEMENT/);
  assert.equal(f.actions.length, 1);
});

test('a visible time may be selected inside a picker, but closing it alone is inconclusive', async () => {
  const picker = node('XCUIElementTypeTimePicker');
  const time = node('XCUIElementTypeButton', { id: 'time', labels: [choose.label] });
  const selected = fixture([picker, { ...time }], page => { page.controls[1].checked = true; });
  await selected.run(choose);
  assert.equal(selected.actions.length, 1);
  const closed = fixture([picker, time], page => { page.controls = [node('Text')]; });
  await assert.rejects(closed.run(choose), /FORM_RESULT_UNVERIFIED/);
  assert.equal(closed.actions.length, 1);
});

test('stale fields and cancelled steps do not dispatch', async () => {
  const f = fixture([node('Switch', { checked: false })]);
  await assert.rejects(f.run(set, AbortSignal.abort(Error('CANCELLED'))), /CANCELLED/);
  const before = structuredClone(f.page);
  f.page.controls[0].bounds.y++;
  await assert.rejects(executeFormAction(set, before, f.device), /STALE_OBSERVATION/);
  assert.equal(f.actions.length, 0);
});

test('a late toggle is verified by reading again, never by tapping again', async () => {
  const f = fixture([node('Switch', { checked: false })]);
  let reads = 0;
  f.device.snapshot = async () => {
    if (++reads === 3) f.page.controls[0].checked = true;
    return structuredClone(f.page);
  };
  await f.run(set);
  assert.equal(f.actions.length, 1);
});

test('a lost acknowledgement or wrong readback never repeats the write', async () => {
  const f = fixture([node('Slider', { value: '25%' })]);
  await assert.rejects(f.run(slide), /FORM_RESULT_UNVERIFIED/);
  assert.equal(f.actions.length, 1);
  const unknown = fixture([node('Checkbox', { checked: false })], () => { throw Error('ACTION_OUTCOME_UNKNOWN'); });
  await assert.rejects(unknown.run(set), /ACTION_OUTCOME_UNKNOWN/);
  assert.equal(unknown.actions.length, 1);
});

test('native iOS checkbox readings support multi-select and absent values are never guessed', async () => {
  const rows = travel => xmlControls('ios', '<root>' + ['音乐', '旅行', '其他'].map((name, i) =>
    '<item type="XCUIElementTypeCheckBox" visible="true" x="10" y="' + (40 + i * 60) +
    '" width="180" height="40" name="box' + i + '" label="' + name + '" value="' + ['1', travel, ''][i] + '"/>'
  ).join('') + '</root>', 'example.memo', 201, 401);
  assert.deepEqual(rows('0').map(c => c.checked), [true, false, undefined]);
});

test('sliders use explicit native percentages, never infer a scale from a raw number', async () => {
  const controls = (platform, value) => {
    const bounds = '[20,50][180,80]';
    if (platform === 'harmony') return harmonyView({
      attributes: { bundleName: 'example.memo', focused: 'true', bounds: '[0,0][201,401]' },
      children: [{ attributes: { id: 'light', description: '亮度', value, type: 'Slider', bounds } }],
    }, 0).controls;
    const props = platform === 'ios'
      ? 'type="XCUIElementTypeSlider" name="light" label="亮度" x="20" y="50" width="160" height="30" visible="true"'
      : 'class="android.widget.SeekBar" resource-id="light" content-desc="亮度" bounds="' + bounds + '" package="example.memo"';
    return xmlControls(platform, '<node ' + props + ' value="' + value + '"/>', 'example.memo', 201, 401);
  };
  for (const platform of Object.keys(roles)) {
    assert.equal(controls(platform, '33')[0].value, undefined);
    const f = fixture(controls(platform, '33%'), page => { page.controls = controls(platform, '60%'); });
    await f.run({ kind: 'setSlider', label: '亮度', percent: 60 });
    assert.deepEqual(f.actions.map(({ action }) => action.kind), ['swipe']);
  }
});
