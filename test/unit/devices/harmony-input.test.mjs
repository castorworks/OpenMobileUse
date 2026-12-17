import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { conversationTools } from '../../../dist/ai/conversation/tools.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { Harmony } from '../../../dist/devices/harmony/driver.js';
import { pending, withDevice } from '../../../dist/devices/session.js';
import { hasWrittenValue, resolveControl, screenAvailable } from '../../../dist/execution/step-model.js';
import { searchForm } from '../../../dist/features/search/verified-search.js';
import { harmonyView, layoutTree } from '../../../dist/perception/layout/native.js';

const previousDir = process.env.OMU_STATE_DIR;
let stateDir;
before(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'omu-harmony-input-'));
  process.env.OMU_STATE_DIR = stateDir;
});
after(async () => {
  if (previousDir === undefined) delete process.env.OMU_STATE_DIR;
  else process.env.OMU_STATE_DIR = previousDir;
  await rm(stateDir, { recursive: true, force: true });
});

function view(value, focused = true, app = 'example.editor') {
  const control = {
    id: 'query',
    role: 'TextInput',
    labels: [],
    editable: true,
    enabled: true,
    secret: false,
    bounds: { x: 0, y: 0, width: 20, height: 20 },
    value,
    focused,
  };
  return { app, window: 'main', rotation: 0, width: 100, height: 100, controls: [control] };
}

function input(
  initial,
  snapshots,
  { replace = false, reply = 'No Error', selector = { id: 'query' }, text = 'X' } = {},
) {
  const target = { platform: 'harmony', id: randomUUID() };
  const commands = [];
  let reads = 0;
  const result = withDevice(target, randomUUID(), async (dispatch) => {
    const phone = new Harmony(target.id, dispatch);
    phone.snapshot = async () => {
      assert.ok(reads < 10, 'input verification should end after a bounded number of reads');
      const observed = snapshots[Math.min(reads++, snapshots.length - 1)];
      if (observed instanceof Error) throw observed;
      return observed;
    };
    phone.shell = async (...args) => {
      commands.push(args);
      return reply;
    };
    await phone.perform(
      { kind: 'input', selector, text, replace },
      initial,
      resolveControl(initial, selector, true),
    );
  });
  return { result, commands, unconfirmed: () => pending(target).map((r) => r.kind) };
}

const focusTap = ['uitest', 'uiInput', 'click', '10', '10'];
const appendAtEnd = ['uitest', 'uiInput', 'keyEvent', '2072', '2082'];
const selectAll = ['uitest', 'uiInput', 'keyEvent', '2072', '2017'];
const deleteSelection = ['uitest', 'uiInput', 'keyEvent', '2055'];
const typeX = ["uitest uiInput text 'X'"];

test('cancellation after selecting text does not send Backspace or type', async () => {
  const target = { platform: 'harmony', id: randomUUID() };
  const controller = new AbortController();
  const commands = [];
  await assert.rejects(withDevice(target, randomUUID(), async dispatch => {
    const phone = new Harmony(target.id, dispatch);
    const initial = view('old');
    phone.snapshot = async () => initial;
    phone.shell = async (...args) => {
      commands.push(args);
      controller.abort(Error('CANCELLED'));
      return 'No Error';
    };
    await phone.perform({ kind: 'input', selector: { id: 'query' }, text: 'X', replace: true },
      initial, initial.controls[0], controller.signal);
  }), /ACTION_OUTCOME_UNKNOWN/);
  assert.deepEqual(commands, [selectAll]);
  assert.deepEqual(pending(target).map(entry => entry.kind), ['input']);
});

for (const [change, snapshot, error] of [
  ['value changed', view('autofilled'), 'INPUT_TARGET_CHANGED'],
  ['foreground app changed', view('', true, 'example.other'), 'INPUT_TARGET_CHANGED'],
  ['same app opened another window', { ...view(''), window: 'details' }, 'INPUT_TARGET_CHANGED'],
  ['field lost focus', view('', false), 'INPUT_FOCUS_UNCONFIRMED'],
]) {
  test('after a confirmed focus tap, no text is sent when the ' + change, async () => {
    const attempt = input(view('', false), [snapshot]);
    await assert.rejects(attempt.result, { message: error });
    assert.deepEqual(attempt.commands, [focusTap]);
    assert.deepEqual(attempt.unconfirmed(), []);
  });
}

test('an id-less field keeps its selected label when focus moves', async () => {
  const original = view('');
  const other = view('');
  Object.assign(original.controls[0], { id: '', labels: ['From'] });
  Object.assign(other.controls[0], { id: '', labels: ['To'] });
  const attempt = input(original, [other], { selector: { label: 'From' } });
  await assert.rejects(attempt.result, { message: 'INPUT_TARGET_CHANGED' });
  assert.deepEqual(attempt.commands, []);
});

test('an anonymous field that moves or gains an ID during preflight cannot receive the write', async () => {
  for (const change of [{ id: 'other' }, { bounds: { x: 0, y: 30, width: 20, height: 20 } }]) {
    const original = view('');
    original.controls[0].id = '';
    const next = structuredClone(original);
    Object.assign(next.controls[0], change);
    const attempt = input(original, [next], { selector: { role: 'TextInput' } });
    await assert.rejects(attempt.result, { message: 'INPUT_TARGET_CHANGED' });
    assert.deepEqual(attempt.commands, []);
  }
});

test('a missing focus tap acknowledgement remains pending', async () => {
  const attempt = input(view('', false), [], { reply: '' });
  await assert.rejects(attempt.result, /^Error: ACTION_OUTCOME_UNKNOWN:/);
  assert.deepEqual(attempt.commands, [focusTap]);
  assert.equal(attempt.unconfirmed().length, 1);
});

test('a brief focus transition before typing needs only one focus tap and one write', async () => {
  const attempt = input(view('', false), [
    Error('FOREGROUND_WINDOW_AMBIGUOUS'),
    view('', false),
    view(''),
    view('X'),
  ]);
  await attempt.result;
  assert.deepEqual(attempt.commands, [focusTap, typeX]);
  assert.deepEqual(attempt.unconfirmed(), []);
});

test('losing the target after clearing does not resend the input', async () => {
  const attempt = input(view('old'), [view('old'), view('', true, 'example.other')], { replace: true });
  await assert.rejects(attempt.result, /^Error: ACTION_OUTCOME_UNKNOWN:/);
  assert.deepEqual(attempt.commands, [selectAll, deleteSelection]);
  assert.deepEqual(attempt.unconfirmed(), ['input']);
});

test('verification tolerates temporary foreground and focus changes after appending', async () => {
  const attempt = input(view('old'), [
    view('old'),
    view('oldX', true, 'example.other'),
    view('oldX', false),
    view('oldX'),
  ]);
  await attempt.result;
  assert.deepEqual(attempt.commands, [appendAtEnd, typeX]);
  assert.deepEqual(attempt.unconfirmed(), []);
});

test('a missing text reply is resolved by reading the expected field value', async () => {
  const attempt = input(view(''), [view(''), view('X')], { reply: '' });
  await attempt.result;
  assert.deepEqual(attempt.commands, [typeX]);
  assert.deepEqual(attempt.unconfirmed(), []);
});

for (const code of ['FOREGROUND_WINDOW_AMBIGUOUS', 'HDC_LAYOUT_UNAVAILABLE']) {
  test('a post-write ' + code + ' cannot trigger another append', async () => {
    const attempt = input(view('old'), [view('old'), Error(code)]);
    await assert.rejects(attempt.result, { message: 'INPUT_NOT_VERIFIED' });
    assert.deepEqual(attempt.commands, [appendAtEnd, typeX]);
  });
}

test('a permanent foreground change after replacing ends verification without rewriting', async () => {
  const attempt = input(view('old'), [view('old'), view(''), view('X', true, 'example.other')], {
    replace: true,
  });
  await assert.rejects(attempt.result, { message: 'INPUT_NOT_VERIFIED' });
  assert.deepEqual(attempt.commands, [selectAll, deleteSelection, typeX]);
});

// Reduced from a Harmony search page. The text displayed in the empty field
// is a changing hint, and only the two intermediate wrappers are invisible.
function wrappedSearch({ stack, proxy, field, owner } = {}) {
  const node = (attributes, ...children) => ({
    attributes: { hostWindowId: '124', enabled: 'true', visible: 'true', ...attributes }, children,
  });
  const wrapper = {
    visible: 'false', focused: 'true', bounds: '[0,0][0,0]', clip: 'false', opacity: '1.000000',
  };
  const editor = node({
    type: 'TextInput', id: 'viewid-151', bounds: '[195,146][858,224]', focused: 'true',
    text: '', hint: '附近美食', ...field,
  });
  const inner = node({ ...wrapper, type: 'BuilderProxyNode', ...proxy }, editor);
  const outer = node({ ...wrapper, type: 'Stack', ...stack }, inner);
  const row = node({
    type: 'Stack', id: 'viewid-139', bounds: '[195,107][858,263]', focused: 'true', clickable: 'false',
  }, outer);
  const submit = node({ type: 'Text', text: '搜索', bounds: '[1020,161][1108,212]' });
  const window = node({
    bundleName: 'example.reviews', focused: 'true', bounds: '[0,107][1216,1667]', ...owner,
  }, row, submit);
  return harmonyView({ attributes: { bounds: '[0,0][1216,2688]' }, children: [window] }, 0);
}

test('a visible search field inside zero-sized ArkUI wrappers accepts one verified Chinese input', async () => {
  const original = wrappedSearch();
  const form = searchForm(original);
  assert.deepEqual(form?.input, { id: 'viewid-151', role: 'TextInput' });
  assert.deepEqual(form.submit, { label: '搜索', role: 'Text' });
  assert.equal(form.field.value, '');
  assert.equal(form.field.focused, true);
  const native = screenControls(original, undefined, undefined, '搜索羊肉粉');
  const tools = conversationTools('t1', 'harmony', native, { screenText: new Map() }, { capabilities: {} });
  const edit = tools.find(t => t.function.name === 'input_text');
  assert.ok(edit);
  const refs = edit.function.parameters.properties.target.enum;
  assert.deepEqual(refs.map(ref => native.targets.get(ref).node), [form.field]);

  const before = wrappedSearch({ field: { hint: '附近小吃' } });
  const after = wrappedSearch({ field: { text: '羊肉粉', hint: '' } });
  const row = layoutTree(after).children[0];
  assert.deepEqual(row.children.map(c => [c.id, c.text]), [['viewid-151', '羊肉粉']]);
  const attempt = input(original, [before, after], { selector: form.input, text: '羊肉粉', replace: true });
  await attempt.result;
  assert.deepEqual(attempt.commands, [["uitest uiInput text '羊肉粉'"]]);
});

// Clearing the query swaps suggestions for history. The app regenerates the
// view IDs, but the focused ArkUI node and its owning window stay the same.
function refreshEditor(id, text, field, owner) {
  return wrappedSearch({
    owner: { abilityName: 'EntryAbility', pagePath: 'pages/Index', ...owner },
    field: { id, text, accessibilityId: '2455', hashcode: '124:2455', ...field },
  });
}

const typeQueryChinese = ["uitest uiInput text '羊肉粉'"];
test('the focus tap can establish the identity of a generated editor before replacement', async () => {
  const before = refreshEditor('viewid-387', 'old', { focused: 'false' });
  const focused = refreshEditor('viewid-387', 'old');
  const blank = refreshEditor('viewid-1089', '');
  const after = refreshEditor('viewid-1089', '羊肉粉');
  const attempt = input(before, [focused, blank, after], {
    selector: searchForm(before).input, text: '羊肉粉', replace: true,
  });
  await attempt.result;
  assert.deepEqual(attempt.commands, [
    ['uitest', 'uiInput', 'click', '526', '185'], selectAll, deleteSelection, typeQueryChinese,
  ]);
});

test('an unrelated or renumbered field before clearing cannot receive even the first key', async () => {
  const before = refreshEditor('viewid-387', 'old');
  for (const changed of [
    refreshEditor('viewid-388', 'old'),
    refreshEditor('viewid-387', 'old', { accessibilityId: '2456', hashcode: '124:2456' }),
  ]) {
    const attempt = input(before, [changed], { selector: searchForm(before).input, text: '羊肉粉', replace: true });
    await assert.rejects(attempt.result, /INPUT_TARGET_CHANGED|INPUT_FOCUS_UNCONFIRMED/);
    assert.deepEqual(attempt.commands, []);
    assert.deepEqual(attempt.unconfirmed(), []);
  }
});

test('a recorded verified search can submit once after an ArkUI editor is renumbered', async () => {
  const target = { platform: 'harmony', id: randomUUID() };
  const steps = [{ action: 'verifiedSearch', query: '羊肉粉', firstResult: false, inApp: 'example.reviews' }];
  const script = await compileScript({ platform: 'harmony', steps }, 'harmony');
  const commands = [];
  await withDevice(target, randomUUID(), async dispatch => {
    const phone = new Harmony(target.id, dispatch);
    // Simulate the result page. No real search or device connection.
    const pages = [
      refreshEditor('viewid-387', 'old'), refreshEditor('viewid-387', 'old'),
      refreshEditor('viewid-1089', ''), refreshEditor('viewid-1089', '羊肉粉'),
      refreshEditor('viewid-1089', '羊肉粉'),
    ];
    pages.at(-1).controls.push({
      ...pages.at(-1).controls.at(-1), labels: ['暂无搜索结果'], bounds: { x: 200, y: 340, width: 300, height: 60 },
    });
    phone.snapshot = async () => pages[commands.length];
    phone.screen.getLockState = async () => ({ power: 'awake', lock: 'unlocked' });
    phone.isLocked = async () => false;
    phone.shell = async (...args) => { commands.push(args); return 'No Error'; };
    const result = await executeRound(phone, 'harmony:test', { script }, AbortSignal.timeout(5000));
    assert.equal(result.status, 'succeeded', result.reason);
  });
  assert.deepEqual(commands, [selectAll, deleteSelection, typeQueryChinese, ['uitest', 'uiInput', 'click', '1064', '186']]);
  assert.deepEqual(pending(target), []);
});

for (const text of ['羊肉粉', '']) {
  test('an ArkUI search editor keeps native identity across ' + (text ? 'replacement' : 'clearing'), async () => {
    const before = refreshEditor('viewid-387', '原有搜索词');
    const blank = refreshEditor('viewid-1089', '');
    const after = text ? refreshEditor('viewid-1090', text) : blank;
    const { input: selector, field } = searchForm(before);
    const attempt = input(before, [before, blank, after], { selector, text, replace: true });
    await attempt.result;
    assert.deepEqual(attempt.commands, [selectAll, deleteSelection, ...(text ? [typeQueryChinese] : [])]);
    assert.ok(hasWrittenValue(before, after, field, undefined, text));
    assert.deepEqual(attempt.unconfirmed(), []);
  });
}

for (const [reason, field, owner] of [
  ['a different native handle', { accessibilityId: '2456', hashcode: '124:2456' }],
  ['a mismatched handle', { hashcode: '124:3000' }],
  ['a missing handle', { accessibilityId: undefined, hashcode: undefined }],
  ['a different role', { type: 'TextArea' }],
  ['a moved field', { bounds: '[195,147][858,225]' }],
  ['a semantic ID', { id: 'recipient' }],
  ['a lost focus', { focused: 'false' }],
  ['a disabled field', { enabled: 'false' }],
  ['an autofilled value matching the requested text', { text: '羊肉粉' }],
  ['a different page', {}, { pagePath: 'pages/Other' }],
]) {
  test('ArkUI never continues after clearing with ' + reason, async () => {
    const before = refreshEditor('viewid-387', 'old');
    const changed = refreshEditor('viewid-1089', '', field, owner);
    const { input: selector } = searchForm(before);
    const attempt = input(before, [before, changed], { selector, text: '羊肉粉', replace: true });
    await assert.rejects(attempt.result, /ACTION_OUTCOME_UNKNOWN: FIELD_NOT_CLEARED/);
    assert.deepEqual(attempt.commands, [selectAll, deleteSelection]);
    assert.deepEqual(attempt.unconfirmed(), ['input']);
  });
}

for (const [description, overrides] of [
  ['nonempty hidden container', { stack: { bounds: '[195,107][858,263]' } }],
  ['clipping wrapper', { proxy: { clip: 'true' } }],
  ['transparent wrapper', { stack: { opacity: '0.000000' } }],
  ['disabled wrapper', { proxy: { enabled: 'false' } }],
  ['password wrapper', { proxy: { password: 'true' } }],
  ['wrapper in another window', { stack: { hostWindowId: '125' } }],
  ['field in another window', { field: { hostWindowId: '125' } }],
  ['transparent field', { field: { opacity: '0' } }],
  ['field without explicit visibility', { field: { visible: undefined } }],
  ['hidden field', { field: { visible: 'false' } }],
]) {
  test('ArkUI search excludes a ' + description + ' from controls and the layout tree', () => {
    const page = wrappedSearch(overrides);
    assert.deepEqual(page.controls.map(c => c.role), ['Stack', 'Text']);
    assert.equal(searchForm(page), undefined);
    assert.deepEqual(layoutTree(page).children[0].children, []);
  });
}

test('a visible password field behind ArkUI wrappers still blocks the screen', () => {
  const page = wrappedSearch({ field: { inputType: 'NewPassword', text: 'masked' } });
  assert.throws(() => screenAvailable(page), /SENSITIVE_OR_BLOCKED_SCREEN/);
  const secret = page.controls.find(c => c.secret);
  assert.deepEqual(secret.labels, []);
  assert.equal(secret.value, undefined);
  assert.equal(secret.editable, false);
  assert.equal(searchForm(page), undefined);
  assert.deepEqual(layoutTree(page).children[0].children, []);
});

// The label of this id-less field changes from the placeholder to the query, and the
// suggestion below it repeats the query. Both reflect nodes seen in a Harmony search UI.
function searchView(value, options = {}) {
  const {
    handle = '38', focused = true, field = {}, window = {}, duplicate = false, rotation = 0,
  } = options;
  const hostWindowId = window.hostWindowId ?? '66';
  const input = {
    attributes: {
      type: 'TextInput', id: '', hostWindowId, bounds: '[24,120][900,204]',
      ...(handle ? { accessibilityId: handle, hashcode: handle } : {}),
      text: value, hint: value ? '' : '搜索', focused: String(focused), ...field,
    },
  };
  const suggestion = { attributes: { type: 'Text', bounds: '[24,250][900,334]', text: 'deepseek' } };
  const fields = [input];
  if (duplicate)
    fields.push({ attributes: { ...input.attributes, hint: '收件人', focused: 'false' } });
  return harmonyView({
    attributes: { bounds: '[0,0][1216,2688]' },
    children: [{
      attributes: {
        bundleName: 'example.chat', hostWindowId, focused: 'true', abilityName: 'EntryAbility',
        pagePath: 'pages/WechatAppPage', bounds: '[0,107][1216,2688]', ...window,
      },
      children: [...fields, suggestion],
    }],
  }, rotation);
}

const searchOptions = { text: 'deepseek', replace: true, selector: { label: '搜索', role: 'TextInput' } };
const typeQuery = ["uitest uiInput text 'deepseek'"];
for (const [description, initialOptions, finalOptions] of [
  ['placeholder disappears', {}, {}],
  ['unique field loses focus and its dump handles change', {}, { handle: '40', focused: false }],
  ['keyboard resizes the window', {}, { window: { bounds: '[0,107][1216,1667]' } }],
  ['bounds identify a field without a handle', { handle: '' }, { handle: '', focused: false }],
]) {
  test('verifies the original search field (' + description + ')', async () => {
    const original = searchView('', initialOptions);
    const beforeWrite = searchView('', { handle: '39', ...initialOptions });
    const attempt = input(original, [beforeWrite, searchView('deepseek', finalOptions)], searchOptions);
    await attempt.result;
    assert.deepEqual(attempt.commands, [typeQuery]);
  });
}

for (const [description, initialOptions, value, finalOptions] of [
  ['a different window handle', {}, 'deepseek', { window: { hostWindowId: '67' } }],
  ['a different page in the same window', {}, 'deepseek', { window: { pagePath: 'pages/Other' } }],
  ['changed orientation', {}, 'deepseek', { rotation: 90 }],
  [
    'a different description at the same bounds',
    { field: { description: 'Find contacts' } },
    'deepseek',
    { focused: false, field: { description: 'Find files' } },
  ],
  [
    'a different resource id at the same bounds',
    { field: { id: 'contacts' } },
    'deepseek',
    { field: { id: 'files' } },
  ],
  ['changed letter case', {}, 'DeepSeek', {}],
  ['a noneditable suggestion alone', {}, '', {}],
  ['duplicate fields at the same bounds', { handle: '' }, 'deepseek', { handle: '', duplicate: true }],
  ['bounds shared by two original fields', { duplicate: true }, 'deepseek', { focused: false }],
]) {
  test('search verification rejects ' + description + ' without resending text', async () => {
    const original = searchView('', initialOptions);
    const attempt = input(original, [original, searchView(value, finalOptions)], searchOptions);
    await assert.rejects(attempt.result, { message: 'INPUT_NOT_VERIFIED' });
    assert.deepEqual(attempt.commands, [typeQuery]);
  });
}
