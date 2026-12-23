import assert from 'node:assert/strict';
import test from 'node:test';
import { CollectionRoute } from '../../../dist/ai/conversation/collection-route.js';
import { CollectionSession } from '../../../dist/ai/conversation/collection-session.js';
import { ConversationGoals } from '../../../dist/ai/conversation/legacy-goals.js';

const task = { app: 'example.guide', query: '书店', limit: 3, format: 'json' };
const listed = '春风书店（东门';
const full = listed + '广场店）';
const second = '西街书店', third = '山谷书城';
const page = { app: task.app, width: 420, height: 860, rotation: 0 };
function text(id, value, y, card) {
  return { id, role: 'android.widget.TextView', labels: [value], card, enabled: true, secret: false,
    editable: false, focused: false, bounds: { x: 20, y, width: 300, height: 30 } };
}
function results(...names) {
  const rows = names.flatMap((label, i) => {
    const y = 150 + i * 200;
    const card = { label, ancestor: 'row', bounds: { x: 0, y, width: page.width, height: 180 } };
    return [text('shop_name', label, y, card), text('price', '¥' + (15 + i), y + 45, card)];
  });
  return { ...page, window: 'list', controls: [text('query', task.query, 10), ...rows] };
}
const detail = (title = full) => ({ ...page, window: 'detail', controls: [text('shop_name', title, 70)] });

function turn(previous) {
  const plan = new ConversationGoals(task, 'android', previous);
  if (!previous) plan.observe(page, { search: task.query, searchApp: page.app });
  const route = new CollectionRoute();
  const session = new CollectionSession();
  const saved = [];
  let selected;
  const read = (view, fresh = structuredClone(view)) => route.read(plan, session, view, async () => fresh,
    async (name, result) => saved.push([name, result.checks[0].node.labels[0]]), selected);
  // Inject the model's already dispatched action, independently of the reader.
  const moved = (view, action, label) => {
    selected = action === 'tap' ? view.controls.find(c => c.labels.includes(label)) : undefined;
    if (action === 'tap') assert.ok(selected);
    session.moved(view, action, label, plan.collectionProgress.items, selected);
  };
  return { plan, route, saved, read, moved };
}

async function openDetail(target = listed) {
  const initial = turn();
  const list = await initial.read(results(listed, second));
  initial.moved(list, 'tap', target);
  return initial;
}

test('a snapshot on a clipped title detail page can resume before or after its full name was saved', async () => {
  for (const complete of [false, true]) {
    const initial = await openDetail();
    if (complete) await initial.read(detail());
    const resumed = turn(initial.plan.snapshot());
    const current = await resumed.read(detail());
    assert.deepEqual(resumed.saved, complete ? [] : [[full, full]]);
    resumed.moved(current, 'back');
    const list = await resumed.read(results(listed, second));
    resumed.moved(list, 'swipe');
    await resumed.read(results(second, third));
    assert.deepEqual(resumed.plan.verifiedPrefix.map(item => item.title), [full, second, third]);
    assert.deepEqual(resumed.saved.at(-1), [third, third]);
  }
});

test('a changed app, competing heading, wrong search or unstable detail never binds a saved title', async () => {
  const initial = await openDetail();
  const pending = initial.plan.snapshot();
  for (const [before, after] of [
    [{ ...detail(), app: 'other.app' }],
    [{ ...detail(), controls: [...detail().controls, text('other', listed + '店）', 130)] }],
    [{ ...detail(), controls: [...detail().controls, text('query', '鲜花', 5)] }],
    [detail(), detail(listed + '店）')],
    [detail(), { ...detail(), window: 'changed' }],
    [detail(), { ...detail(), controls: [text('new_id', full, 70)] }],
  ]) {
    const resumed = turn(pending);
    await resumed.read(before, after);
    assert.deepEqual(resumed.saved, []);
    assert.deepEqual(resumed.plan.verifiedPrefix, []);
  }
  await initial.read(detail());
  const resumed = turn(initial.plan.snapshot());
  await resumed.read(detail(listed + '分店）'));
  await resumed.read(detail(), { ...detail(), window: 'changed' });
  assert.deepEqual(resumed.saved, []);
  assert.deepEqual(resumed.plan.verifiedPrefix.map(item => item.title), [full, second]);
});

test('a detail reading must match the row explicitly opened from the list', async () => {
  const unselected = turn();
  await unselected.read(results(listed, second));
  const wrong = await openDetail(second);
  const returned = await openDetail();
  returned.moved(detail(), 'back');
  for (const attempt of [unselected, wrong, returned]) {
    await attempt.read(detail());
    assert.deepEqual(attempt.plan.verifiedPrefix, []);
    assert.deepEqual(attempt.saved, [[listed, listed], [second, second]]);
  }
  const selected = await openDetail();
  await selected.read(detail());
  await selected.read(detail());
  assert.deepEqual(selected.saved, [[listed, listed], [second, second], [full, full]]);
  assert.deepEqual(selected.plan.verifiedPrefix.map(item => item.title), [full, second]);
});

test('a reordered page cannot extend saved evidence until a new pair of reads restores overlap', async () => {
  const { route, read, moved, plan, saved } = turn();
  const initial = await read(results(full, second));
  moved(initial, 'swipe');
  const changed = await read(results(second, full));
  assert.equal(route.orderUnverified, true);
  moved(changed, 'swipe');
  await read(results('南街书店', '西门书店'), results(full, second));
  assert.equal(route.orderUnverified, true);
  assert.deepEqual(saved, [[full, full], [second, second]]);
  const recovered = await read(results(full, second));
  assert.equal(route.orderUnverified, false);
  moved(recovered, 'swipe');
  await read(results(second, third));
  assert.deepEqual(plan.verifiedPrefix.map(item => item.title), [full, second, third]);
});
