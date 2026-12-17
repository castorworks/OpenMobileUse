import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { executeStep, guardObservation, observationId, screenAvailable } from '../../../dist/execution/steps.js';
import { requireObservation, RunCaptures } from '../../../dist/service/runs/capture.js';
import { RunExecution } from '../../../dist/service/runs/execution.js';
import { RunSubmission } from '../../../dist/service/runs/submission.js';

const back = { kind: 'back' };
const swipe = { kind: 'swipe', from: { x: 0.5, y: 0.78 }, to: { x: 0.5, y: 0.26 }, duration: 400 };
const node = (role, id, bounds, label, clickable = false) => ({
  role, id, bounds, labels: label ? [label] : [], clickable,
  enabled: true, editable: false, focused: false, secret: false,
});

// Reduced from two observations of the same Harmony detail page. The header
// button stays in place while ArkUI regenerates the slide and caption IDs.
function detail(next = false) {
  const box = { x: 207, y: 140, width: 577, height: 78 };
  return {
    app: 'example.reviews', window: 'detail', width: 1216, height: 2688, rotation: 0,
    controls: [
      node('Text', 'title', { x: 50, y: 350, width: 300, height: 65 }, '店铺详情'),
      node('Text', 'review', { x: 165, y: 950, width: 1008, height: 136 }, '评价内容', true),
      node('Button', '[0]viewid-5654', { x: 166, y: 130, width: 618, height: 98 }, '', true),
      node('Swiper', '[100]viewid-5655', { ...box }),
      node('Stack', next ? '[0]viewid-5712' : '[0]viewid-5708', { ...box }),
      node('Text', next ? '[1]viewid-5713' : '[1]viewid-5709',
        { ...box, y: 153, height: 53 }, next ? '米线' : '红烧牛肉面'),
      node('Stack', '[0]viewid-5656', { ...box }, '', true),
      node('Stack', '[0]viewid-5657', { x: 166, y: 107, width: 524, height: 98 }, '', true),
    ],
  };
}

test('system Back tolerates a rotating caption but the same slide cannot authorize a tap or swipe', async () => {
  const id = 'harmony:phone', before = detail(), after = detail(true);
  let sent = 0;
  const device = { snapshot: async () => after, back: async () => { sent++; } };
  await executeStep(device, id, back, guardObservation(id, before, back, screenAvailable));
  assert.equal(sent, 1);
  assert.notEqual(observationId(id, before), observationId(id, after));
  const point = { x: 0.4, y: 0.065 };
  for (const step of [
    { kind: 'tap', point },
    { kind: 'tap', selector: { id: before.controls[2].id, role: 'Button' } },
    { ...swipe, from: point },
  ]) assert.throws(() => guardObservation(id, before, step, screenAvailable)(after), /STALE_OBSERVATION/);
});

function captureFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE service_observations(id TEXT PRIMARY KEY, deviceId TEXT, at INTEGER, expires INTEGER, before TEXT, view TEXT)');
  const artifacts = { async save(id, kind, type, bytes, meta, commit) { commit?.(); } };
  const captures = new RunCaptures(db, artifacts, 60_000, assert.fail);
  const execution = new RunExecution([], {}, captures, artifacts, { event() {} });
  const submission = new RunSubmission({ data: { db } });
  const sent = [];
  const device = {
    async screenshot() { return Buffer.from('89504e470d0a1a0a0000000d49484452000004c000000a80', 'hex'); },
    async snapshot() { return detail(true); },
    async back() { sent.push('back'); },
    async perform(step) { sent.push(step.kind); },
  };
  const run = {
    device, platform: 'harmony', row: { id: 'capture', deviceId: 'phone' }, job: {},
    signal: new AbortController().signal, request: { kind: 'capture', input: {} },
  };
  return {
    db, run, sent, captures,
    capture: async (before = detail()) => (await captures.capture(run, before)).result,
    prepare: request => submission.prepare(request, {}, run.platform),
    dispatch: request => execution.execute({ ...run, request }, () => {}),
  };
}

test('moving capture credentials permit only system Back at submission and again at dispatch', async t => {
  const { db, run, sent, capture, prepare, dispatch } = captureFixture(t);
  const frame = await capture(), id = frame.backObservationId;
  assert.ok(id);
  assert.equal(frame.stable, false);
  assert.equal(frame.observationId, undefined);
  assert.equal(frame.gestureObservationId, undefined);
  const request = step => ({ deviceId: 'phone', kind: 'step', input: { step, observationId: id } });
  const stale = { status: 409, code: 'STALE_OBSERVATION' };
  assert.throws(() => requireObservation(db, id, 'phone'), stale);
  assert.throws(() => requireObservation(db, id, 'another', undefined, back), stale);
  for (const step of [
    { action: 'tap', x: 0.2, y: 0.4 }, { action: 'tap', id: 'review' },
    { action: 'swipe', fromX: 0.5, fromY: 0.7, toX: 0.5, toY: 0.5 },
    { action: 'input', id: 'field', text: '米线' }, { action: 'goHome' },
  ]) {
    await assert.rejects(prepare(request(step)), stale);
    await assert.rejects(dispatch(request(step)), stale);
  }
  run.platform = 'ios';
  await assert.rejects(prepare(request({ action: 'back', id: 'return' })), stale);
  run.platform = 'harmony';
  const command = request({ action: 'back' });
  await prepare(command);
  const fresh = detail();
  run.device.snapshot = async () => fresh;
  assert.equal((await dispatch(command)).status, 'succeeded');
  fresh.controls[0].labels = ['另一家店铺'];
  assert.equal((await dispatch(command)).reason, 'STALE_OBSERVATION');
  db.exec('UPDATE service_observations SET expires=0');
  await assert.rejects(dispatch(command), stale);
  assert.deepEqual(sent, ['back']);
});

test('only a passive carousel change can grant the separate Back credential', async t => {
  const { run, captures, capture } = captureFixture(t);
  const stable = await capture(detail(true));
  assert.ok(stable.observationId);
  assert.equal(stable.backObservationId, undefined);
  for (const change of [
    v => { v.controls[0].bounds.x++; },
    v => { v.controls[1].labels = ['其他评价']; },
    v => { v.controls[5].labels = ['确认支付']; },
    v => { v.controls[5].focused = true; },
  ]) {
    const before = detail();
    change(before);
    assert.equal((await capture(before)).backObservationId, undefined, String(change));
  }
  run.device.isLocked = async () => true;
  assert.equal((await capture()).backObservationId, undefined);
  run.device.isLocked = async () => false;
  run.platform = 'ios';
  assert.equal((await capture()).backObservationId, undefined);
  run.platform = 'android';
  const { gestureObservationId, backObservationId } = await capture();
  assert.ok(gestureObservationId && backObservationId);
  captures.requireForStep(gestureObservationId, 'phone', swipe);
  captures.requireForStep(backObservationId, 'phone', back);
  assert.throws(() => captures.requireForStep(gestureObservationId, 'phone', back), /STALE_OBSERVATION/);
  assert.throws(() => captures.requireForStep(backObservationId, 'phone', swipe), /STALE_OBSERVATION/);
});

test('Back still checks page identity, actions, focus, sensitive fields and overlays', () => {
  const validate = guardObservation('harmony:phone', detail(), back, screenAvailable);
  for (const change of [
    v => { v.window = 'order'; },
    v => { v.controls[0].labels = ['其他店铺']; },
    v => { v.controls[2].enabled = false; },
    v => { v.controls[3].bounds.height++; },
    v => { v.controls[4].focused = true; },
    v => { v.controls[5].labels = ['确认付款']; },
    v => { v.controls[5].clickable = true; },
    v => { v.controls[5].editable = true; },
    v => { v.controls[6].id = 'other-action'; },
    v => { v.controls.push(node('Button', 'overlay', v.controls[5].bounds, '新操作', true)); },
  ]) {
    const fresh = detail(true);
    change(fresh);
    assert.throws(() => validate(fresh), /STALE_OBSERVATION/, String(change));
  }
  for (const change of [n => { n.secret = true; }, n => { n.role = 'AlertDialog'; }]) {
    const fresh = detail(true);
    change(fresh.controls[5]);
    assert.throws(() => validate(fresh), /SENSITIVE_OR_BLOCKED_SCREEN/);
  }
});

test('a rotating label must be inside a small carousel on an independently identifiable page', () => {
  for (const change of [
    v => { v.controls[3].role = 'Stack'; },
    v => { v.controls[3].bounds.height = 2200; },
    v => { v.controls[5].bounds.x = 0; },
    v => { v.controls.splice(0, 2); },
  ]) {
    const before = detail(), after = detail(true);
    change(before);
    change(after);
    assert.throws(() => guardObservation('harmony:phone', before, back)(after), /STALE_OBSERVATION/);
  }
});

test('Android Back retains resource IDs even in a rotating ViewPager', () => {
  const before = detail();
  Object.assign(before.controls[3], { role: 'androidx.viewpager.widget.ViewPager', id: 'pkg:id/offers' });
  Object.assign(before.controls[4], { role: 'android.widget.FrameLayout', id: 'pkg:id/slide' });
  Object.assign(before.controls[5], { role: 'android.widget.TextView', id: 'pkg:id/caption' });
  const validate = guardObservation('android:phone', before, back, screenAvailable);
  const next = structuredClone(before);
  next.controls[5].labels = ['米线'];
  validate(next);
  next.controls[5].id = 'pkg:id/other';
  assert.throws(() => validate(next), /STALE_OBSERVATION/);
});

test('iOS Back still verifies the selected navigation button and its hit stack', () => {
  const button = { ...node('XCUIElementTypeButton', 'back',
    { x: 10, y: 100, width: 80, height: 80 }, '返回', true), navigation: true };
  const before = detail();
  before.controls.push(button);
  const step = { kind: 'back', selector: { id: button.id, role: button.role } };
  const validate = guardObservation('ios:phone', before, step, screenAvailable);
  const next = detail(true);
  next.controls.push(button);
  validate(next);
  next.controls.push({ ...button, id: 'delete', labels: ['删除'] });
  assert.throws(() => validate(next), /STALE_OBSERVATION/);
});

for (const platform of ['harmony', 'ios', 'android']) {
  test(platform + ' swipe tolerates rounding only with the same target, focus and endpoint stack', () => {
    const id = platform + ':phone', before = detail();
    const validate = guardObservation(id, before, swipe, screenAvailable);
    const fresh = detail(true);
    fresh.controls[1].bounds.y++;
    validate(fresh);
    for (const change of [
      v => { v.controls[1].bounds.y += 20; },
      v => { v.controls[1].labels = ['另一条评价']; },
      v => { v.controls[0].focused = true; },
      v => { v.controls.push(node('Button', 'overlay', v.controls[1].bounds, '删除', true)); },
      v => { v.rotation = 90; },
    ]) {
      const changed = structuredClone(fresh);
      change(changed);
      assert.throws(() => validate(changed), /STALE_OBSERVATION/, String(change));
    }
    before.controls[1].bounds.y = Math.round((before.height - 1) * swipe.to.y);
    const moved = structuredClone(before);
    moved.controls[1].bounds.y++;
    assert.throws(() => guardObservation(id, before, swipe)(moved), /STALE_OBSERVATION/);
  });
}
