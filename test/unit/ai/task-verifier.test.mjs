import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import { verifyGoal } from '../../../dist/ai/conversation/task-verifier.js';
import { EvidenceNotes, pageLabel } from '../../../dist/ai/conversation/evidence-notes.js';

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
  assert.deepEqual(calls[0].messages.map(m => m.role), ['system', 'user']);
  for (const invalid of [{ observationId: 'stale' }, { cited: ['f1', 'f1'] }, { cited: ['f3'] },
    { cited: [] }, { expected: -1 }, { state: 'unknown' }, { unexpected: true }]) {
    assert.equal((await assessment(inputs, { ...verdict, ...invalid })).result.state, 'unverified');
  }
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, missing: 'missing field' })).result.state, 'partial');
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, delivery: 'missing' })).result.state, 'partial');
  assert.equal((await assessment(inputs, { ...verdict, expected: 1, delivery: undefined })).result.state, 'unverified');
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
