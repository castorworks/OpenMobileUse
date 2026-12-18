import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationGoals } from '../../../dist/ai/conversation/goals.js';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

const name = '城市指南', app = 'example.guide';
const task = '打开城市指南，搜鲜花，列出前两家店铺的名称';
const signal = new AbortController().signal;
const node = (label, role = 'Text') => ({
  id: '', role, labels: [label], editable: false, enabled: true, secret: false, focused: false,
  bounds: { x: 20, y: 150, width: 100, height: 28 },
});
const page = (app, ...controls) => ({ app, window: 'list', width: 400, height: 800, rotation: 0, controls });
const right = page(app, node('春日花店'));
const wrong = page('other.inventory', node(name));
const proof = { search: '鲜花', searchApp: app };
const save = (plan, view) => plan.saveItem(view, view.controls[0], [], [], structuredClone(view)).outcome;

test('an unnamed source becomes fixed once the search is verified, including across continuation', async () => {
  const request = '搜鲜花，列出前两家店铺的名称';
  const plan = new ConversationGoals(request, 'ios');
  plan.observe(right, proof);
  assert.equal(save(plan, right), 'observed');
  for (const current of [plan, new ConversationGoals(request, 'ios', plan.snapshot())]) {
    assert.equal(current.collectionAppName, app);
    assert.equal(await current.checkCollectionApp(wrong, {}, signal), false);
    assert.equal(await current.checkCollectionApp(right, {}, signal), true);
  }
});

test('only a ranked search with a named source requires app identification', () => {
  for (const [request, source] of [
    [task, name], ['在城市指南里搜索鲜花，列出前两家店铺', name],
    ['打开城市指南APP，搜索鲜花，列出前两家店铺', name],
    ['Open Metro Shops, search for flowers, list the first two shops', 'Metro Shops'],
    ['打开搜索框，搜索鲜花，列出前两家店铺', undefined],
    ['打开城市指南，搜索鲜花', undefined], ['打开城市指南，列出前两家店铺', undefined],
    ['搜索鲜花，列出前两家店铺', undefined],
  ]) assert.equal(new ConversationGoals(request, 'android').collectionAppName, source, request);
});

test('a verified display name binds receipts, item reads and continuation to the same app', async () => {
  for (const platform of ['harmony', 'android', 'ios']) {
    let lookups = 0;
    const device = { listApps: async () => { lookups++; return [{ id: app, name }]; } };
    const plan = new ConversationGoals(task, platform);
    assert.equal(await plan.checkCollectionApp(wrong, device, signal), false);
    plan.observe(wrong, { ...proof, searchApp: wrong.app });
    assert.equal(plan.verify(wrong).reason, 'APP_NOT_FOREGROUND');
    assert.equal(plan.completedSearch, undefined);
    assert.equal(await plan.checkCollectionApp(right, device, signal), true);
    assert.equal(lookups, 1);
    plan.observe(right, { ...proof, searchApp: wrong.app });
    assert.equal(plan.completedSearch, undefined);
    plan.observe(right, proof);
    assert.equal(save(plan, wrong), 'FINDING_UNVERIFIED');
    assert.equal(save(plan, right), 'observed');
    const snapshot = plan.snapshot();
    const resumed = new ConversationGoals(task, platform, snapshot);
    assert.equal(resumed.completedSearch, proof.search);
    assert.equal(await resumed.checkCollectionApp(wrong, device, signal), false);
    assert.equal(save(resumed, wrong), 'FINDING_UNVERIFIED');
    assert.equal(await resumed.checkCollectionApp(right, device, signal), true);
    assert.equal(lookups, 1);
    const changed = new ConversationGoals(task.replace(name, '邻里商圈'), platform, snapshot);
    assert.equal(changed.completedSearch, undefined);
    assert.deepEqual(changed.findings, []);
    snapshot.findings.app = wrong.app;
    assert.equal(new ConversationGoals(task, platform, snapshot).completedSearch, undefined);
  }
});

test('only application labels, exact named launches and explicit bundle names identify the source', async () => {
  const ios = new ConversationGoals(task, 'ios');
  assert.equal(await ios.checkCollectionApp(wrong, {}, signal), false);
  const labeled = page(app, node(name, 'XCUIElementTypeApplication'));
  assert.equal(await ios.checkCollectionApp(labeled, {}, signal), true);
  const plan = new ConversationGoals(task, 'harmony');
  plan.observe(wrong, { search: proof.search, launch: { name: wrong.app, app: wrong.app } });
  assert.equal(plan.completedSearch, undefined);
  plan.observe(right, { ...proof, launch: { name, app } });
  assert.equal(plan.completedSearch, proof.search);
  const qualified = new ConversationGoals(task.replace(name, app), 'android');
  assert.equal(await qualified.checkCollectionApp(wrong, { listApps: async () => [{ id: wrong.app, name: app }] }, signal), false);
  qualified.observe(right, proof);
  assert.equal(qualified.completedSearch, proof.search);
  const duplicate = new ConversationGoals(task, 'android');
  const device = { listApps: async () => [{ id: app, name }, { id: wrong.app, name }] };
  assert.equal(await duplicate.checkCollectionApp(right, device, signal), false);
});

test('with only bundle IDs, one verified home icon and matching foreground can identify a source', async () => {
  const desktop = page('example.home', node(name));
  const device = { listApps: async () => [{ id: app }], foregroundApp: async () => app };
  const swiped = new ConversationGoals(task, 'android');
  swiped.collectionMoved(wrong, 'home', undefined, desktop.app);
  swiped.collectionMoved(desktop, 'swipe', undefined, desktop.app);
  swiped.collectionMoved(desktop, 'tap', desktop.controls[0]);
  assert.equal(await swiped.checkCollectionApp(right, device, signal), true);
  for (const [view, home, foreground, expected] of [
    [desktop, desktop.app, app, true], [desktop, undefined, app, false],
    [desktop, desktop.app, wrong.app, false], [wrong, desktop.app, app, false],
    [page(desktop.app, node(name), node(name)), desktop.app, app, false],
  ]) {
    const plan = new ConversationGoals(task, 'harmony');
    assert.equal(await plan.checkCollectionApp(view, device, signal), false);
    plan.collectionMoved(view, 'tap', view.controls[0], home);
    assert.equal(await plan.checkCollectionApp(right, { ...device, foregroundApp: async () => foreground }, signal), expected);
    if (!expected) assert.equal(await plan.checkCollectionApp(right, device, signal), false);
  }
});

test('an identical query in an unrelated foreground app never authorizes a collection or recording', async () => {
  const view = page(wrong.app, { ...node('鲜花'), bounds: { x: 10, y: 10, width: 200, height: 32 } },
    { ...node('', 'List'), id: 'results', bounds: { x: 0, y: 100, width: 390, height: 690 } },
    { ...node('春日花店'), id: 'title' });
  const device = { snapshot: async () => structuredClone(view), listApps: async () => [{ id: app, name }] };
  const decide = async (messages, tools, deadline, count) => {
    count();
    const observation = JSON.parse(messages.at(-1).content);
    assert.equal(observation.requiredApp, name);
    assert.equal(tools.some(t => t.function.name === 'save_item'), false);
    if (observation.lastBlocker?.outcome === 'APP_NOT_FOREGROUND') throw Error('TIME_BUDGET');
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'finish',
      function: { name: 'finish', arguments: JSON.stringify({
        observationId: observation.observationId, evidence: 'foreground', message: 'done',
      }) } }] };
  };
  const recorded = [];
  const result = await runConversation(device, 'test', 'harmony', [{ user: task }], decide,
    AbortSignal.timeout(3000), async step => recorded.push(step), () => {}, () => true);
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(recorded, []);
});
