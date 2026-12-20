import assert from 'node:assert/strict';
import test from 'node:test';
import { executeAppAction } from '../../../dist/execution/app-actions.js';

const settings = { android: 'com.android.settings', ios: 'com.apple.Preferences', harmony: 'com.huawei.hmos.settings' };
const roles = { android: 'android.widget.EditText', ios: 'XCUIElementTypeTextField', harmony: 'TextInput' };
const from = 'example.notes', target = 'example.maps';
const handoff = { kind: 'handoffText', appName: '地图', label: '目的地' };
const switchTo = appName => ({ kind: 'switchByName', appName });

function phone(platform = 'android') {
  const field = (id, label, value, focused) => ({
    id, labels: [label], role: roles[platform], enabled: true, editable: true, focused, secret: false, value,
    bounds: { x: 20, y: 40, width: 280, height: 50 },
  });
  const page = (app, editor) => ({ app, window: app + '.main', width: 320, height: 640, rotation: 0, controls: [editor] });
  const source = page(from, field('body', '正文', '  城北路 9 号 ', true));
  const destination = page(target, field('search', '目的地', '', false));
  const operations = [];
  let current = source;
  const device = {
    listApps: async () => [{ id: from, name: '笔记' }, { id: target, name: '地图' }],
    foregroundApp: async () => current.app,
    snapshot: async () => structuredClone(current),
    async launch(step, guard) {
      const app = step.app === 'settings' ? settings[platform] : step.app;
      guard(app);
      operations.push([step.kind, app]);
      current = app === target ? destination : { ...destination, app };
      return app;
    },
    async perform(step, view, node) {
      assert.equal(current.app, target);
      assert.equal(step.kind, 'input');
      assert.equal(step.replace, false);
      assert.equal(node.value, '');
      assert.equal(node, view.controls[0]);
      operations.push([step.kind, step.selector.label]);
      current.controls[0].value = step.text;
    },
  };
  const run = (step, signal) => executeAppAction(step, structuredClone(current), device, platform, signal);
  return { run, source, destination, operations, device };
}

for (const platform of Object.keys(settings)) {
  test(platform + ' switches by localized display name, explicit ID and Settings without reopening', async () => {
    const f = phone(platform);
    await f.run(switchTo('地图'));
    await f.run(switchTo(target));
    assert.deepEqual(f.operations, [['switchApp', target]]);
    await f.run(switchTo('系统设置'));
    await f.run(switchTo('settings'));
    assert.deepEqual(f.operations, [['switchApp', target], ['switchApp', settings[platform]]]);
  });
  test(platform + ' hands off the current source to the named empty field and does not submit or retain a literal', async () => {
    for (const value of ['  城北路 9 号 ', '人民公园 ☀️']) {
      const f = phone(platform);
      f.source.controls[0].value = value;
      f.destination.controls.push({ ...f.destination.controls[0], id: 'caption', role: 'Text', editable: false });
      const command = structuredClone(handoff);
      assert.equal(await f.run(command), undefined);
      assert.deepEqual(command, handoff);
      assert.deepEqual(f.operations, [['switchApp', target], ['input', '目的地']]);
      assert.equal(f.destination.controls[0].value, value);
      assert.equal(f.source.controls[0].value, value);
    }
  });
}

test('app lookup does not guess from a partial name, ambiguous aliases or an unlisted ID', async () => {
  const f = phone();
  await assert.rejects(f.run(switchTo('地')), /APP_NAME_UNRESOLVED/);
  await assert.rejects(f.run(switchTo('example.missing')), /APP_ID_NOT_LISTED/);
  await assert.rejects(f.run({ ...handoff, appName: '笔记' }), /HANDOFF_SAME_APP/);
  f.device.listApps = async () => [{ id: 'example.work', name: '微信' }, { id: 'com.tencent.mm' }];
  await assert.rejects(f.run(switchTo('微信')), /AMBIGUOUS_APP_NAME/);
  assert.deepEqual(f.operations, []);
  delete f.device.listApps;
  await assert.rejects(f.run(switchTo('地图')), /APP_NAME_UNRESOLVED/);
  await f.run(switchTo(target));
  assert.deepEqual(f.operations, [['switchApp', target]]);
});

test('handoff rejects unsafe, missing or unstable sources before switching away', async () => {
  for (const changes of [
    { secret: true }, { focused: false }, { enabled: false }, { id: 'OTPField' }, { labels: ['验证码'] },
    { labels: ['Password'] }, { value: undefined }, { value: '   ' }, { value: '●●●●' }, { value: 'z'.repeat(201) },
    { value: 'one\ntwo' }, { value: 'submit\uE007' },
  ]) {
    const f = phone();
    Object.assign(f.source.controls[0], changes);
    await assert.rejects(f.run(handoff));
    assert.deepEqual(f.operations, []);
  }
  const f = phone();
  f.source.controls.push({ ...f.source.controls[0] });
  await assert.rejects(f.run(handoff), /AMBIGUOUS_ELEMENT/);
  f.source.controls.pop();
  f.device.listApps = async () => {
    f.source.controls[0].value = '屏幕已更新';
    return [{ id: target, name: '地图' }];
  };
  await assert.rejects(f.run(handoff), /STALE_OBSERVATION/);
  assert.deepEqual(f.operations, []);
});

test('an ambiguous, protected, occupied or changing destination never receives the original text', async () => {
  for (const mode of ['ambiguous', 'secret', 'occupied', 'unknown', 'login', 'moved', 'dialog']) {
    const f = phone();
    const fields = f.destination.controls;
    if (mode === 'ambiguous') fields.push({ ...fields[0], id: 'duplicate' });
    if (mode === 'secret') fields[0].secret = true;
    if (mode === 'occupied') fields[0].value = 'existing';
    if (mode === 'unknown') delete fields[0].value;
    if (mode === 'login') fields[0].id = 'verificationCode';
    if (mode === 'dialog') fields.push({ ...fields[0], role: 'Alert', editable: false });
    if (mode === 'moved') {
      const snapshot = f.device.snapshot;
      f.device.snapshot = async () => {
        const view = await snapshot();
        if (view.app === target) fields[0].id = 'another';
        return view;
      };
    }
    await assert.rejects(f.run(handoff));
    assert.deepEqual(f.operations, [['switchApp', target]], mode);
  }
});

test('handoff requires foreground and readback evidence, redacts failures and never retries input', async () => {
  for (const mode of ['unknown', 'unverified', 'drift']) {
    const f = phone();
    let writes = 0;
    f.device.perform = async () => {
      writes++;
      if (mode === 'unknown') throw Error('ACTION_OUTCOME_UNKNOWN: ' + f.source.controls[0].value);
      if (mode === 'drift') f.destination.app = 'example.unrelated';
    };
    await assert.rejects(f.run(handoff), { message: mode === 'unknown' ? 'ACTION_OUTCOME_UNKNOWN' :
      mode === 'drift' ? 'APP_NOT_FOREGROUND' : 'INPUT_NOT_VERIFIED' });
    assert.equal(writes, 1);
  }
});

test('a lock, an aborted operation or a redirected launch stops the handoff', async () => {
  const locked = phone();
  locked.device.isLocked = async () => true;
  await assert.rejects(locked.run(handoff), /DEVICE_LOCKED/);
  assert.deepEqual(locked.operations, []);
  const controller = new AbortController();
  const f = phone();
  const launch = f.device.launch;
  f.device.launch = async (...args) => {
    controller.abort(Error('CANCELLED'));
    return launch(...args);
  };
  await assert.rejects(f.run(handoff, controller.signal), /CANCELLED/);
  assert.deepEqual(f.operations, [['switchApp', target]]);
  const redirected = phone();
  redirected.device.launch = async (_step, guard) => { guard('example.unrelated'); assert.fail('wrong app'); };
  await assert.rejects(redirected.run(handoff), /APP_NOT_FOREGROUND/);
  assert.deepEqual(redirected.operations, []);
});
