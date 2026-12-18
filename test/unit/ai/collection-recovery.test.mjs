import assert from 'node:assert/strict';
import test from 'node:test';
import { CollectionRoute } from '../../../dist/ai/conversation/collection-route.js';
import { CollectionSession } from '../../../dist/ai/conversation/collection-session.js';
import { ConversationGoals } from '../../../dist/ai/conversation/goals.js';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { conversationTools } from '../../../dist/ai/conversation/tools.js';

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
  const read = (view, fresh = structuredClone(view)) => route.read(plan, session, view, async () => fresh,
    async (name, result) => saved.push([name, result.checks[0].node.labels[0]]));
  const next = view => {
    const native = screenControls(view, undefined, undefined, '', true);
    const tools = conversationTools('t1', 'android', native, { screenText: new Map() }, { capabilities: {} });
    return route.next(plan, session, undefined, view, 'android', native, tools, 't1');
  };
  return { plan, route, saved, read, next };
}

async function openDetail() {
  const initial = turn();
  const list = await initial.read(results(listed, second));
  const tap = initial.next(list);
  assert.equal(tap.name, 'tap');
  tap.commit({ outcome: 'dispatched' });
  return initial;
}

test('a checkpoint on a clipped title detail page can resume before or after its full name was saved', async () => {
  for (const complete of [false, true]) {
    const initial = await openDetail();
    if (complete) await initial.read(detail());
    const resumed = turn(initial.plan.snapshot());
    const current = await resumed.read(detail());
    assert.deepEqual(resumed.saved, complete ? [] : [[full, full]]);
    const back = resumed.next(current);
    assert.equal(back.name, 'back');
    back.commit({ outcome: 'dispatched' });
    assert.equal(resumed.next(await resumed.read(detail())), undefined);
    const list = await resumed.read(results(listed, second));
    assert.equal(resumed.next(list).args.direction, 'up');
    const end = await resumed.read(results(second, third));
    assert.deepEqual(JSON.parse(resumed.plan.verify(end).answer), [full, second, third]);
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
    assert.equal(resumed.next(await resumed.read(before, after)), undefined);
    assert.deepEqual(resumed.saved, []);
    assert.deepEqual(resumed.plan.verifiedPrefix, []);
  }
  await initial.read(detail());
  const resumed = turn(initial.plan.snapshot());
  assert.equal(resumed.next(await resumed.read(detail(listed + '分店）'))), undefined);
  assert.equal(resumed.next(await resumed.read(detail(), { ...detail(), window: 'changed' })), undefined);
});

test('manual return and a model back both release the detail without tapping an unresolved title twice', async () => {
  for (const action of ['manual', 'back']) {
    const route = await openDetail();
    if (action === 'back') route.route.modelMoved(action);
    const list = await route.read(results(listed, second, third));
    assert.equal(route.next(list), undefined);
    assert.deepEqual(route.plan.collectionProgress.items.map(i => i.title), [listed, second, third]);
    assert.deepEqual(route.plan.verifiedPrefix, []);

    const complete = await openDetail();
    await complete.read(detail());
    if (action === 'back') complete.route.modelMoved(action);
    const returned = await complete.read(results(listed, second));
    assert.equal(complete.next(returned).args.direction, 'up');
  }
});

test('a reordered known page blocks forward navigation until a stable observation restores overlap', async () => {
  const { route, read, next, plan } = turn();
  await read(results(full, second));
  const moved = await read(results(second, full));
  assert.equal(route.orderUnverified, true);
  assert.equal(next(moved), undefined);
  route.modelMoved('swipe');
  const unstable = await read(results('南街书店', '西门书店'), results(full, second));
  assert.equal(route.orderUnverified, true);
  assert.equal(next(unstable), undefined);
  const recovered = await read(results(full, second));
  assert.equal(route.orderUnverified, false);
  assert.equal(next(recovered).args.direction, 'up');
  const end = await read(results(second, third));
  assert.deepEqual(JSON.parse(plan.verify(end).answer), [full, second, third]);
});
