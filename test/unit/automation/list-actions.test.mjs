import assert from 'node:assert/strict';
import test from 'node:test';
import { executeListAction } from '../../../dist/execution/list-actions.js';
import { containsPoint, pointInView } from '../../../dist/execution/selectors.js';

const roles = {
  android: ['androidx.recyclerview.widget.RecyclerView', 'android.widget.LinearLayout', 'android.widget.TextView'],
  ios: ['XCUIElementTypeTable', 'XCUIElementTypeCell', 'XCUIElementTypeStaticText'],
  harmony: ['List', 'ListItem', 'Text'],
};
const viewport = { x: 50, y: 120, width: 300, height: 500 };
const node = (role, id, bounds, label = '') => ({
  role, id, bounds, labels: label ? [label] : [], enabled: true, secret: false, focused: false, editable: false,
});
function page(platform, labels) {
  const [list, row, text] = roles[platform];
  const controls = [node(list, 'list', viewport)];
  for (const [index, label] of labels.entries()) {
    const y = 140 + 100 * index;
    const parent = node(row, 'row', { x: 50, y, width: 300, height: 90 });
    if (platform !== 'ios') parent.clickable = true;
    const title = node(text, 'title', { x: 70, y: y + 20, width: 100, height: 40 }, label);
    title.clickable = false;
    controls.push(parent, title);
  }
  return { app: 'example.reader', window: 'main', windowIdentity: 'same', width: 400, height: 800, rotation: 0, controls };
}

const find = { kind: 'findInList', direction: 'up', label: '目标' };
const open = { kind: 'openListItem', label: '目标' };
const bottom = { kind: 'scrollToEdge', edge: 'bottom' };
function fixture(...pages) {
  const actions = [];
  const device = {
    snapshot: async () => structuredClone(pages[Math.min(actions.length, pages.length - 1)]),
    perform: async step => { actions.push(step); },
  };
  return { actions, device, run: (step, signal) => executeListAction(step, pages[0], device, signal) };
}

for (const platform of Object.keys(roles)) {
  test(platform + ' finds a unique label by scrolling inside the current list and never taps it', async () => {
    const start = page(platform, ['甲', '乙', '目标页']);
    const done = page(platform, ['乙', '目标页', '目标']);
    start.controls.push(node('Button', 'outside', { x: 20, y: 40, width: 160, height: 50 }, '目标'));
    const f = fixture(start, done);
    await f.run(find);
    assert.equal(f.actions.length, 1);
    const [motion] = f.actions;
    assert.equal(motion.kind, 'swipe');
    assert.ok(motion.from.y > motion.to.y);
    for (const p of [motion.from, motion.to]) assert.ok(containsPoint(viewport, pointInView(start, p)));
    const reverse = fixture(start, done);
    await reverse.run({ ...find, direction: 'down' });
    assert.equal(reverse.actions[0].kind, 'swipe');
    assert.ok(reverse.actions[0].from.y < reverse.actions[0].to.y);
  });

  test(platform + ' targets a labelled row and keeps its horizontal swipe inside the row', async () => {
    const start = page(platform, ['甲', '目标', '乙']);
    const f = fixture(start);
    await f.run(find);
    assert.deepEqual(f.actions, []);
    await f.run(open);
    assert.equal(f.actions[0].kind, 'tap');
    assert.ok(containsPoint(start.controls[4].bounds, pointInView(start, f.actions[0].point)));
    for (const direction of ['left', 'right']) {
      await f.run({ kind: 'swipeRow', label: '目标', direction });
      const motion = f.actions.at(-1);
      assert.equal(motion.kind, 'swipe');
      assert.equal(motion.from.y, motion.to.y);
      assert.equal(motion.from.x < motion.to.x, direction === 'right');
      for (const p of [motion.from, motion.to])
        assert.ok(containsPoint(start.controls[3].bounds, pointInView(start, p)));
    }
    assert.equal(f.actions.length, 3);
  });
}

test('scroll to top and bottom requires visible boundary evidence, including when already there', async () => {
  const start = page('ios', ['甲', '乙']);
  const f = fixture(start, page('ios', ['乙', '没有更多了']));
  await f.run(bottom);
  assert.equal(f.actions.length, 1);
  assert.ok(f.actions[0].from.y > f.actions[0].to.y);
  const g = fixture(page('harmony', ['Top of list', '甲']));
  await g.run({ kind: 'scrollToEdge', edge: 'top' });
  await assert.rejects(g.run({ ...find, direction: 'down' }), /LIST_ITEM_NOT_FOUND/);
  assert.deepEqual(g.actions, []);
});

test('an unchanged or looping list is not confirmation of its boundary', async () => {
  const a = page('android', ['甲', '乙']);
  const b = page('android', ['乙', '丙']);
  const unchanged = fixture(a);
  await assert.rejects(unchanged.run(bottom), /LIST_NO_PROGRESS/);
  assert.equal(unchanged.actions.length, 1);
  const loop = fixture(a, b, a);
  await assert.rejects(loop.run(find), /LIST_NO_PROGRESS/);
  assert.equal(loop.actions.length, 2);
});

test('an unlabelled edge requires recent movement in the correct direction followed by stable reads', async () => {
  const a = page('harmony', ['甲', '乙']);
  const b = page('harmony', ['乙', '丙']);
  for (const [edge, initial, final] of [['bottom', a, b], ['top', b, a]]) {
    const f = fixture(initial, final);
    const reads = [];
    const snapshot = f.device.snapshot;
    f.device.snapshot = async () => { reads.push(f.actions.length); return snapshot(); };
    await f.run({ kind: 'scrollToEdge', edge });
    assert.deepEqual(reads, [0, 1, 1, 2, 2, 2, 2]);
    assert.ok(f.actions.every(s => (s.from.y > s.to.y) === (edge === 'bottom')));
  }
  const reverse = fixture(b, a);
  await assert.rejects(reverse.run(bottom), /LIST_NO_PROGRESS/);
  const replacement = fixture(a, page('harmony', ['新数据']));
  await assert.rejects(replacement.run(bottom), /LIST_NO_PROGRESS/);
});

test('an indefinitely changing list stops at the scroll budget', async () => {
  const f = fixture(...Array.from({ length: 11 }, (_, i) => page('ios', ['项目' + i, '项目' + (i + 1)])));
  await assert.rejects(f.run(find), /LIST_SCROLL_LIMIT/);
  assert.equal(f.actions.length, 8);
});

test('duplicate fields, missing viewport, conflicting lists, and disabled targets fail closed', async () => {
  const ordinary = () => page('android', ['目标', '甲']);
  const disabled = ordinary();
  disabled.controls[2].enabled = false;
  const competing = ordinary();
  competing.controls.push(node('List', 'other', { x: 0, y: 640, width: 300, height: 100 }));
  const noList = ordinary();
  noList.controls.shift();
  for (const [scenario, expected] of [
    [page('ios', ['目标', '目标']), /AMBIGUOUS_ELEMENT/],
    [page('ios', []), /LIST_LAYOUT_UNAVAILABLE/], [competing, /LIST_LAYOUT_UNAVAILABLE/],
    [noList, /LIST_LAYOUT_UNAVAILABLE/], [disabled, /ELEMENT_DISABLED/],
  ]) {
    const f = fixture(scenario);
    await assert.rejects(f.run(open), expected);
    assert.deepEqual(f.actions, []);
  }
});

test('list actions accept payment and delete labels', async () => {
  for (const label of ['支付', '删除']) {
    const f = fixture(page('harmony', [label]));
    await f.run({ ...open, label });
    assert.equal(f.actions[0].kind, 'tap');
  }
});

test('window changes, sensitive controls and cancellation stop the search before any further gesture', async () => {
  const start = page('android', ['甲', '乙']);
  const target = page('android', ['乙', '目标']);
  const sensitive = structuredClone(target);
  sensitive.controls[2].secret = true;
  for (const [next, code] of [
    [{ ...target, app: 'other' }, /LIST_CONTEXT_CHANGED/],
    [{ ...target, windowIdentity: 'another' }, /LIST_CONTEXT_CHANGED/],
    [sensitive, /SENSITIVE_OR_BLOCKED_SCREEN/],
  ]) {
    const f = fixture(start, next);
    await assert.rejects(f.run(find), code);
    assert.equal(f.actions.length, 1);
  }
  const changed = fixture(start);
  changed.device.snapshot = async () => target;
  await assert.rejects(changed.run(find), /STALE_OBSERVATION/);
  assert.deepEqual(changed.actions, []);
  const stopped = fixture(start);
  const controller = new AbortController();
  stopped.device.perform = async step => { stopped.actions.push(step); controller.abort(); };
  await assert.rejects(stopped.run(find, controller.signal), { name: 'AbortError' });
  assert.equal(stopped.actions.length, 1);
  const unknown = fixture(start);
  unknown.device.perform = async step => { unknown.actions.push(step); throw Error('ACTION_OUTCOME_UNKNOWN'); };
  await assert.rejects(unknown.run(find), /ACTION_OUTCOME_UNKNOWN/);
  assert.equal(unknown.actions.length, 1);
});
