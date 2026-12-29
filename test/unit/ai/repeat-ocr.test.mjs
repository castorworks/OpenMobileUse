import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import sharp from 'sharp';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';

const view = {
  app: 'example.inbox', window: 'Thread', windowIdentity: 'thread-1', controls: [],
  width: 240, height: 480, rotation: 0, visualStatusBarHeight: 16,
};
const old = { x: .72, y: .46 }, shifted = { x: .72, y: .42 }, added = { x: .72, y: .62 };
const draft = { x: .35, y: .88 }, send = { x: .85, y: .88 };
// Identical strokes at every occurrence, including the draft. Avoid host fonts.
const text = Buffer.from('<svg width="40" height="14"><path fill="none" stroke="#202020" stroke-width="2" ' +
  'd="M2 1V13M10 1V13M2 7H10M14 9H21Q21 2 15 6Q11 14 21 12M25 1V13M29 1V13M33 9a3 4 0 1 1 6 0a3 4 0 1 1-6 0"/></svg>');

async function screen(rows) {
  const lines = [{ text: 'Sam', x: .5, y: .1, confidence: 1 },
    ...rows.map(point => ({ text: 'Hello', ...point, confidence: 1 }))];
  if (rows.includes(draft)) lines.push({ text: 'Send', ...send, confidence: 1 });
  const image = await sharp({ create: { width: view.width, height: view.height, channels: 3, background: 'white' } })
    .composite(rows.map(({ x, y }) => ({ input: text, left: Math.round(x * view.width) - 20,
      top: Math.round(y * view.height) - 7 }))).png().toBuffer();
  return { image, lines, editing: rows.includes(draft) };
}

async function repeat(t, rows, point, stableRows = rows, useImages = true) {
  t.mock.method(timers, 'setTimeout', async () => {});
  const before = await screen([old, draft]);
  const after = await screen(rows);
  const stable = stableRows === rows ? after : await screen(stableRows);
  const actions = [];
  let cited = false, reread = false;
  const current = () => !actions.length ? before : cited ? stable : after;
  const phone = {
    async snapshot() {
      const frame = current();
      const id = frame === before ? 'before' : frame === after ? 'after' : 'recheck';
      return verifiedAndroidVisualView({ ...view, visualEditorInactive: !frame.editing }, id, frame.image);
    },
    screenshot: assert.fail, back: assert.fail,
    perform: async step => { actions.push(step); },
  };
  const recognize = async () => {
    if (cited) reread = true;
    return current().lines;
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    assert.equal(cited, false, 'never retry a send to resolve a missing receipt');
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    assert.equal(obs.singleFrame, true);
    if (!actions.length || rows.length > 1) {
      assert.equal(obs.repeatedText.filter(r => r.text === 'Hello').length, 2);
      assert.ok(!obs.screenText.some(r => r.text === 'Hello'), 'duplicate OCR rows have no unique tap ref');
    }
    cited = actions.length > 0;
    const name = cited ? (useImages ? 'finish_visual' : 'finish') : 'tap';
    assert.ok(tools.some(tool => tool.function.name === name));
    const proof = useImages ? point : { resultX: point.x, resultY: point.y, evidence: 'foreground' };
    const args = cited ? { ...proof, message: 'A second Hello appears in the thread with Sam.' }
      : { target: obs.screenText.find(r => r.text === 'Send').ref };
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: obs.observationId, function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] };
  };
  const intent = { observeOnly: false, requested: ['send'],
    criteria: [{ effect: 'send', condition: 'new message', content: 'Hello', scope: 'Sam', minimum: 'L3' }] };
  const result = await runConversation(phone, 'android:example', 'android', [{ user: 'Send "Hello" to Sam again.' }],
    decide, AbortSignal.timeout(10_000), async () => {}, () => {}, () => true, undefined, useImages, undefined, recognize,
    { intent, detectIcons: async () => ({ icons: [], iconStatus: 'ok' }) });
  assert.deepEqual(actions, [{ kind: 'tap', point: send }]);
  assert.equal(result.modelCalls, 2);
  return { result, reread };
}

test('a repeated OCR message is verified by citing the additional stable non-editor row', async t => {
  const { result, reread } = await repeat(t, [shifted, added], added);
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(reread, true);
  const [criterion] = result.completion.criteria;
  assert.equal(criterion.verified, true);
  assert.equal(criterion.level, 'L3');
  assert.equal(criterion.source, 'ocr');
});

test('OCR-only decisions can cite a repeated result without an actionable ref', async t => {
  const { result } = await repeat(t, [shifted, added], added, undefined, false);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.completion.criteria[0].source, 'ocr');
});

for (const [description, rows, citation, stable] of [
  ['only the old row remains', [old], old],
  ['the old row only moved', [shifted], shifted],
  ['the citation points to the older occurrence', [shifted, added], shifted],
  ['the citation points to the unchanged draft', [old, draft], draft],
  ['the additional row disappears during the recheck', [shifted, added], added, [shifted]],
]) {
  test('a repeated OCR message stays unverified when ' + description, async t => {
    const { result } = await repeat(t, rows, citation, stable);
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
    assert.equal(result.completion.criteria[0].verified, false);
  });
}

const panel = { x: .66, y: .88 }, star = { x: .25, y: .78 }, posted = { x: .75, y: .75 };

async function sendBoth(t, scenario) {
  t.mock.method(timers, 'setTimeout', async () => {});
  const before = await screen([old, draft]);
  const after = await screen(scenario === 'no addition' ? [shifted] :
    scenario === 'opposite side' ? [shifted, { x: .23, y: added.y }] : [shifted, added]);
  if (scenario === 'different scope') after.lines[0].text = 'Lee';
  if (scenario === 'draft remains') after.lines.push(...before.lines.slice(-2));
  if (scenario === 'failed send') after.lines.push({ text: 'Send failed', x: .7, y: .69, confidence: 1 });
  const finalImage = await sharp(after.image).composite([{
    left: 170, top: 350, input: Buffer.from('<svg width="20" height="20">' +
      '<path fill="#145aa2" d="M10 0L13 7L20 7L15 12L17 20L10 15L3 20L5 12L0 7L7 7Z"/></svg>'),
  }]).png().toBuffer();
  const controls = [null, ['Symbols', panel], ['Star', star], ['Send', send]];
  const actions = [];
  const phone = {
    async snapshot() {
      const n = actions.length;
      const image = n === 0 ? before.image : n === 4 ? finalImage : after.image;
      return verifiedAndroidVisualView({ ...view, visualEditorInactive: n !== 0 && n !== 3 }, 'stage-' + n, image);
    },
    screenshot: assert.fail, back: assert.fail,
    perform: async step => { actions.push(step); },
  };
  const recognize = async () => {
    if (!actions.length) return before.lines;
    const control = controls[actions.length];
    return control ? [...after.lines, { text: control[0], ...control[1], confidence: 1 }] : after.lines;
  };
  // Neither the wait nor the panel tap explicitly cites the preceding send.
  const script = ['Send', 'wait', 'Symbols', 'Star', 'Send', 'finish_visual'];
  if (scenario === 'no wait') script.splice(1, 1);
  if (scenario === 'early finish') script.splice(2, 0, 'early');
  let decisions = 0;
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    const next = script[decisions++];
    assert.ok(next, 'observing an intermediate result requires no additional model calls');
    if (next === 'wait' && scenario === 'stable') assert.equal(obs.checkingDraft, true);
    if ((next === 'Symbols' && scenario === 'stable') || next === 'early') {
      assert.equal(obs.criteria[0].verified, true);
      assert.equal(obs.criteria[1].verified, false);
      assert.equal(obs.awaitingResult, false);
      assert.equal(obs.checkingDraft, undefined);
    }
    const name = next === 'early' ? 'finish' : next === 'wait' || next === 'finish_visual' ? next : 'tap';
    assert.ok(tools.some(tool => tool.function.name === name));
    const args = name === 'tap' ? { target: obs.screenText.find(r => r.text === next).ref }
      : name === 'wait' ? {} : next === 'early' ? { evidence: 'foreground', message: 'Both appear visible.' }
      : { ...posted, message: 'A second Hello and a star appear in the thread with Sam.' };
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: obs.observationId, function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] };
  };
  const intent = { observeOnly: false, requested: ['send'], criteria: [
    { effect: 'send', condition: 'new message', content: 'Hello', scope: 'Sam', minimum: 'L3' },
    { effect: 'send', condition: 'new star', scope: 'Sam', minimum: 'L3' },
  ] };
  if (scenario === 'condition only') intent.criteria[0] = { effect: 'send', condition: 'New Hello visible for Sam', minimum: 'L3' };
  if (scenario === 'missing anchors') intent.criteria[0] = { effect: 'send', condition: 'Outgoing message', minimum: 'L3' };
  if (scenario === 'explicit receipt') intent.criteria[0].minimum = 'L4';
  const result = await runConversation(phone, 'android:example', 'android', [{ user: 'Send "Hello" to Sam again, then send a star.' }],
    decide, AbortSignal.timeout(10_000), async () => {}, () => {}, () => true, undefined, true, undefined, recognize,
    { intent, detectIcons: async () => ({ icons: [], iconStatus: 'ok' }) });
  return { result, actions };
}

test('a wait and panel tap can retain a stable additional OCR row before a second send without a citation', async t => {
  const { result, actions } = await sendBoth(t, 'stable');
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(actions, [send, panel, star, send].map(point => ({ kind: 'tap', point })));
  assert.equal(result.modelCalls, 6);
  assert.deepEqual(result.completion.criteria.map(c => [c.verified, c.level, c.source]),
    [[true, 'L3', 'ocr'], [true, 'L3', 'visual']]);
});

for (const [scenario, calls] of [['no wait', 5], ['condition only', 6], ['early finish', 7]]) {
  test('stable new text allows exactly the remaining action with ' + scenario, async t => {
    const { result, actions } = await sendBoth(t, scenario);
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.equal(result.modelCalls, calls);
    assert.deepEqual(actions, [send, panel, star, send].map(point => ({ kind: 'tap', point })));
    assert.deepEqual(result.completion.criteria.map(c => c.source), ['ocr', 'visual']);
  });
}

for (const scenario of ['no addition', 'different scope', 'opposite side', 'draft remains', 'failed send', 'explicit receipt', 'missing anchors']) {
  test('an uncited first send blocks subsequent writes with ' + scenario, async t => {
    const { result, actions } = await sendBoth(t, scenario);
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
    assert.deepEqual(actions, [{ kind: 'tap', point: send }]);
    assert.deepEqual(result.completion.criteria.map(c => c.verified), [false, false]);
  });
}
