import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import { verifyGoal } from '../../../dist/ai/conversation/task-verifier.js';
import { EvidenceNotes, pageLabel, requestedLabels } from '../../../dist/ai/conversation/evidence-notes.js';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { conversationPrompt } from '../../../dist/ai/conversation/prompts.js';

test('long native titles stay marked as excerpts on screen, in saved evidence and after resume', () => {
  const prefix = '甲'.repeat(139);
  const labels = [prefix + '🐼不可见的结尾', '乙'.repeat(140)];
  const controls = labels.map((text, i) => ({
    id: 'title' + i, labels: [text], role: 'Text', enabled: true, editable: false, secret: false,
    focused: false, bounds: { x: 0, y: 20 + 30 * i, width: 90, height: 20 },
  }));
  const view = { app: 'example', window: 'main', width: 100, height: 200, rotation: 0, controls };
  const screen = screenControls(view, undefined, undefined, '');
  assert.equal(screen.controls[0].label, prefix);
  assert.equal(screen.controls[0].truncated, true);
  assert.equal(screen.controls[1].truncated, undefined);
  const notes = new EvidenceNotes();
  const reading = notes.read('device', view, view, ['n1', 'n2'], screen.targets, new Map());
  notes.save(reading);
  const restored = new EvidenceNotes(JSON.parse(JSON.stringify(notes.snapshot())));
  assert.deepEqual(restored.evidence[0].fields, [
    { source: 'native', value: prefix, truncated: true }, { source: 'native', value: labels[1] },
  ]);
  assert.deepEqual(restored.promptNotes(), [prefix + '… · ' + labels[1]]);
  assert.ok(restored.verified(reading));
  assert.doesNotMatch(JSON.stringify(restored.snapshot()), /不可见的结尾/);
  const policy = conversationPrompt({ dialogue: [{user: 'Read this title'}], savedNotes: restored.promptNotes() }, []);
  assert.match(policy, /excerpts/);
});

test('a cross-page result can prove several named landmarks, never transient, sensitive or unrequested labels', () => {
  const row = label => ({ labels: [label], bounds: { x: 10, y: 20, width: 90, height: 20 } });
  const view = { app: 'settings', window: 'home', width: 120, height: 200, rotation: 0,
    controls: [row('更多连接'), row('桌面和壁纸'), row('私人文本'), row('验证码'), { ...row('编辑'), editable: true }] };
  const request = '确认更多连接、桌面和壁纸、验证码、编辑和新内容';
  const after = { ...view, controls: [...view.controls, row('新内容')] };
  assert.deepEqual(requestedLabels(request, view, after), ['更多连接', '桌面和壁纸']);
  assert.equal(requestedLabels(request, view, { ...after, window: 'other' }), undefined);
  assert.equal(requestedLabels(request, view, { ...after, controls: [] }), undefined);
});

function evidence(id, value) {
  return { id, app: 'example', observedAt: new Date().toISOString(), fields: [{ source: 'native', value }] };
}

function assessment(entries, verdict, completion = 'complete', missing) {
  const goal = { request: 'Compare the observations.', answer: 'Both are present.',
    current: { app: 'example', source: 'foreground' }, evidence: entries, observationId: 't4' };
  const calls = [];
  const loop = new AgentTurn(async (messages, tools, deadline, count) => {
    calls.push({ messages, tools });
    count();
    return { role: 'assistant', content: null, tool_calls: [{ id: 'review', type: 'function', function: {
      name: 'verify_goal', arguments: JSON.stringify({ observationId: 't4', ...verdict }),
    } }] };
  }, Date.now() + 5000, () => {});
  return verifyGoal(loop, goal, completion, missing).then(result => ({ result, calls, count: loop.modelCalls }));
}

test('direct proof uses no extra model call and an explicit gap overrides a success claim', async () => {
  const direct = await assessment([]);
  assert.equal(direct.result.state, 'complete');
  assert.equal(direct.calls.length, 0);
  const partial = await assessment([], undefined, 'complete', 'one requirement missing');
  assert.equal(partial.result.state, 'partial');
  assert.equal(partial.calls.length, 0);
  assert.equal((await assessment([], undefined, 'unverified')).result.state, 'unverified');
});

test('review checks provenance, distinct readings, observation scope and missing requirements', async () => {
  const inputs = [evidence('f1', 'Ａ'), evidence('f2', ' a ')];
  const verdict = { delivery: 'included', state: 'complete', cited: ['f1', 'f2'], expected: 2 };
  const { result, calls, count } = await assessment(inputs, verdict);
  assert.equal(result.state, 'partial');
  assert.equal(count, 1);
  assert.deepEqual(calls[0].tools.map(t => t.function.name), ['verify_goal']);
  assert.match(calls[0].messages[0].content, /bare name.+delivery=missing/);
  assert.deepEqual(calls[0].messages.map(m => m.role), ['system', 'user']);
  for (const invalid of [{ observationId: 'stale' }, { cited: ['f1', 'f1'] }, { cited: ['f3'] },
    { cited: [] }, { expected: -1 }, { state: 'unknown' }, { unexpected: true }]) {
    assert.equal((await assessment(inputs, { ...verdict, ...invalid })).result.state, 'unverified');
  }
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, missing: 'missing field' })).result.state, 'partial');
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, delivery: 'missing' })).result.state, 'partial');
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, delivery: undefined })).result.state, 'unverified');
});

test('distinct branches count even under the same title, while repeated readings and headings do not', async () => {
  const store = (id, branch, pageLabel) => ({
    ...evidence(id, '咖啡店'), pageLabel, detailCount: 1,
    fields: ['咖啡店', branch].map(value => ({ source: 'native', value })),
  });
  const verdict = { state: 'complete', delivery: 'included', cited: ['f1', 'f2'], expected: 2 };
  const first = store('f1', '浦东店', '浦东');
  const distinct = await assessment([first, store('f2', '虹桥店', '虹桥')], verdict);
  assert.equal(distinct.result.state, 'complete');
  const duplicate = await assessment([first, store('f2', '浦东店', '附近')], verdict);
  assert.equal(duplicate.result.state, 'partial');
  assert.match(duplicate.result.missing, /1 distinct/);
  const rich = store('f2', '浦东店', '详情页');
  rich.fields.push({ source: 'native', value: '浦东大道99号' });
  rich.detailCount++;
  assert.equal((await assessment([first, rich], verdict)).result.state, 'partial');
  assert.equal((await assessment([rich, first], verdict)).result.state, 'partial');
  assert.equal((await assessment([store('f1', '300人点赞'), store('f2', '301人点赞')], verdict)).result.state, 'partial');
});

test('large reviews share the planning budget and respect smaller configured windows in bounded batches', async () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({
    ...evidence('f' + i, 'Shop ' + i), detailCount: 0,
    fields: ['Shop ' + i, '甲'.repeat(140), '乙'.repeat(140)].map(value => ({ source: 'native', value })),
  }));
  const all = entries.map(e => e.id);
  const verdict = { state: 'complete', delivery: 'included', cited: all, expected: 30 };
  const full = await assessment(entries, verdict);
  assert.equal(full.result.state, 'complete');
  assert.equal(full.count, 1);
  for (const badBatch of [false, true]) {
    const calls = [];
    const decide = async (messages, tools, deadline, count) => {
      count();
      assert.ok(Buffer.byteLength(JSON.stringify([messages, tools])) <= decide.contextBytes);
      const reading = JSON.parse(messages.at(-1).content);
      const cited = reading.evidence.map(e => e.id);
      calls.push(cited);
      if (badBatch && calls.length === 2) cited.push('invalid-id');
      return { tool_calls: [{ function: { name: 'verify_goal', arguments: JSON.stringify({
        ...verdict, cited, observationId: 't4', missing: ' ',
      }) } }] };
    };
    decide.contextBytes = 14000;
    const loop = new AgentTurn(decide, Date.now() + 5000, () => {});
    const result = await verifyGoal(loop, { request: 'List 30 shops', answer: 'Table',
      current: { app: 'example', source: 'foreground' }, evidence: entries, observationId: 't4' }, 'review');
    assert.equal(result.state, badBatch ? 'unverified' : 'complete');
    assert.ok(calls.length > 1 && calls.length <= 9);
    if (!badBatch) {
      assert.deepEqual(calls.slice(0, -1).flat(), all);
      assert.deepEqual(result.cited, all);
    }
  }
});

test('a working note cannot create verified evidence or block a later verified reading', () => {
  const notes = new EvidenceNotes({ request: 'read', notes: ['example value'] });
  const entry = evidence('f1', 'example value');
  const reading = { ...entry, values: ['example value'] };
  assert.deepEqual(notes.evidence, []);
  assert.equal(notes.verified(reading), false);
  notes.save(reading);
  const resumed = new EvidenceNotes(JSON.parse(JSON.stringify({ request: 'read', ...notes.snapshot() })));
  assert.equal(resumed.verified(reading), true);
  assert.deepEqual(resumed.evidence, [entry]);
});

test('matching readings upgrade in place across tools and checkpoints without combining conflicting records', () => {
  const reading = (pageLabel, ...values) => ({ app: 'app', pageLabel, observedAt: new Date().toISOString(),
    values, fields: values.map(value => ({ source: 'native', value })) });
  const notes = new EvidenceNotes();
  notes.save(reading('A', 'Title'));
  notes.save(reading('A', 'Title'), 0);
  notes.save(reading('A', 'Title', 'one'), 1);
  const restored = new EvidenceNotes(JSON.parse(JSON.stringify(notes.snapshot())));
  restored.save(reading('A', 'Title', 'one', 'two'), 2);
  restored.save(reading('A', 'Title'));
  restored.save(reading('A', 'Title', 'two', 'one'), 2);
  assert.deepEqual(restored.evidence.map(e => e.id), ['f1']);
  assert.deepEqual(restored.items, [{ title: 'Title', details: ['one', 'two'], reviews: [] }]);
  assert.deepEqual([...restored.notes], ['Title · one · two']);
  restored.save(reading('B', 'Title'), 0);
  restored.save(reading('A', 'Title', 'different'), 1);
  assert.equal(restored.evidence.length, 3);
  assert.deepEqual(restored.evidence[0].fields.map(f => f.value), ['Title', 'one', 'two']);
});

test('repeated native labels do not inflate detail count or shift a review into the details', () => {
  const notes = new EvidenceNotes();
  const controls = ['One', 'One', 'Detail', 'Review'].map((value, i) => ({
    id: 'field' + i, labels: [value], role: 'Text', enabled: true, editable: false, secret: false,
    focused: false, bounds: { x: 0, y: 20 + 30 * i, width: 90, height: 20 },
  }));
  const view = { app: 'example', window: 'main', width: 100, height: 200, rotation: 0, controls };
  const targets = new Map(controls.map(node => [node.id, { node, selector: { id: node.id } }]));
  const result = notes.read('device', view, view, [...targets.keys()], targets, new Map(), undefined, 2);
  notes.save(result, result.detailCount);
  assert.equal(result.steps.length, 3);
  assert.deepEqual(notes.items, [{ title: 'One', details: ['Detail'], reviews: ['Review'] }]);
});

test('a partially scrolled row title cannot displace the native navigation bar heading', () => {
  const controls = [
    { role: 'TitleBar', labels: [], bounds: { x: 0, y: 100, width: 800, height: 180 } },
    { role: 'Text', id: 'row.title', labels: ['Row'], bounds: { x: 10, y: 290, width: 160, height: 50 } },
    { role: 'Text', id: '', labels: ['Clipped'], bounds: { x: 10, y: 100, width: 160, height: 6 } },
    { role: 'Text', id: 'screen.title_id', labels: ['Parent'], bounds: { x: 110, y: 150, width: 180, height: 70 } },
  ];
  assert.equal(pageLabel({ height: 2400, controls }), 'Parent');
  controls[3].id = '';
  assert.equal(pageLabel({ height: 2400, controls }), 'Parent');
});

test('page context excludes secrets, editable fields, navigation and interactive controls', () => {
  const node = { labels: ['private'], role: 'Text', id: '', bounds: { y: 3 } };
  const controls = [{ ...node, secret: true }, { ...node, editable: true }, { ...node, clickable: true },
    { ...node, navigation: true }, { ...node, bounds: { y: 300 } }];
  assert.equal(pageLabel({ height: 500, controls }), undefined);
  assert.equal(pageLabel({ height: 500, controls: [...controls, { ...node, labels: ['Page A'] }] }), 'Page A');
});
