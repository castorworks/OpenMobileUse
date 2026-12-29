import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import sharp from 'sharp';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';
import { chatArguments } from '../../helpers/chat-call.mjs';
import { runConversation } from '../../helpers/intent.mjs';

const view = {
  app: 'example.inbox', window: 'Thread', windowIdentity: 'thread-1', controls: [],
  width: 240, height: 480, rotation: 0, visualStatusBarHeight: 16, visualEditorInactive: true,
};
const symbol = { x: .75, y: .5 };
const send = { x: .85, y: .88 };
const blank = await sharp({ create: { width: 240, height: 480, channels: 3, background: 'white' } }).png().toBuffer();
const marked = await sharp(blank).composite([{
  left: 170, top: 230, input: Buffer.from('<svg width="20" height="20"><path fill="#2145ab" d="M10 0L20 10L10 20L0 10Z"/></svg>'),
}]).png().toBuffer();

async function sendSymbol(t, scenario, frames) {
  t.mock.method(timers, 'setTimeout', async () => {});
  const actions = [];
  let cited = false, rechecked = false;
  const phone = {
    async snapshot() {
      if (cited) rechecked = true;
      if (frames) {
        const i = actions.length ? (cited ? 2 : 1) : 0;
        return verifiedAndroidVisualView({ ...view }, 'capture' + i, frames[i]);
      }
      const visible = actions.length ? !(cited && scenario === 'disappears') : scenario === 'preexisting';
      return verifiedAndroidVisualView({ ...view }, visible ? 'marked' : 'blank', visible ? marked : blank);
    },
    screenshot: assert.fail, back: assert.fail,
    perform: async step => { actions.push(step); },
  };
  const recognize = async () => {
    const lines = [{ text: 'Sam', x: .5, y: .1, confidence: 1 }];
    if (!actions.length) lines.push({ text: 'Send', ...send, confidence: 1 });
    if (actions.length && scenario === 'failed') lines.push({ text: 'Send failed', x: .5, y: .5, confidence: 1 });
    return lines;
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    assert.equal(cited, false, 'verification must not replay the action or require another decision');
    const obs = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
    assert.equal(obs.singleFrame, true);
    assert.ok(messages.some(m => Array.isArray(m.content)));
    cited = actions.length > 0;
    const name = cited ? (frames ? 'finish' : 'finish_visual') : scenario === 'coordinates' ? 'tap_visual' : 'tap';
    assert.ok(tools.some(tool => tool.function.name === name));
    const args = cited ? { ...(frames ? {evidence:'foreground'} : symbol), completion: 'complete', message: 'The new symbol appears in the thread with Sam.' }
      : name === 'tap_visual' ? { ...send, label: 'Send' } : { target: obs.screenText.find(line => line.text === 'Send').ref };
    return { role: 'assistant', content: null, tool_calls: [{
      type: 'function', id: obs.observationId, function: { name, arguments: chatArguments(name, obs.observationId, args) },
    }] };
  };
  const intent = { observeOnly: false, requested: ['send'],
    criteria: [{ effect: 'send', condition: 'new symbol', scope: 'Sam', minimum: scenario === 'receipt' ? 'L4' : 'L3' }] };
  const result = await runConversation(phone, 'android:example', 'android', [{ user: 'Send the selected symbol to Sam.' }],
    decide, AbortSignal.timeout(10_000), async () => {}, () => {}, () => true, undefined, true, undefined, recognize,
    { intent, detectIcons: async () => ({ icons: [], iconStatus: 'ok' }) });
  assert.deepEqual(actions, [{ kind: 'tap', point: send }]);
  assert.equal(result.modelCalls, 2);
  return { result, rechecked };
}

test('a new stable symbol in the intended scope can satisfy a visual send criterion', async t => {
  const { result, rechecked } = await sendSymbol(t, 'new');
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(rechecked, true);
  assert.equal(result.completion.criteria[0].level, 'L3');
  assert.equal(result.completion.criteria[0].source, 'visual');
});

test('a coordinate tap at a uniquely observed OCR control also binds the action', async t => {
  const { result } = await sendSymbol(t, 'coordinates');
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.completion.criteria[0].level, 'L3');
});

const glyph = (x, y, color = '#147fa2') => ({
  left: x - 9, top: y - 9,
  input: Buffer.from('<svg width="18" height="18"><circle cx="9" cy="9" r="8" fill="' + color +
    '"/><path fill="white" d="M6 5h4v5h4v3H6Z"/></svg>'),
});
const screen = (...icons) => sharp(blank).composite(icons).png().toBuffer();
const draftImage = await screen(glyph(175, 185), glyph(45, 422));
const postedImage = await screen(glyph(175, 150), glyph(175, 367));
const movedImage = await screen(glyph(175, 116), glyph(175, 333));

test('a graphic moving from the draft into a scrolling list survives a new incoming row without a model point', async t => {
  const { result } = await sendSymbol(t, 'scroll', [draftImage, postedImage, movedImage]);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.completion.criteria[0].source, 'visual');
});

for (const [name, after, stable] of [
  ['old row alone', await screen(glyph(175, 150)), await screen(glyph(175, 116))],
  ['different image', await screen(glyph(175, 150), glyph(175, 367, '#b03220')), movedImage],
  ['disappearing result', postedImage, await screen(glyph(175, 116))],
  ['draft remains', await screen(glyph(175, 150), glyph(175, 367), glyph(45, 422)), movedImage],
  ['receipt', postedImage, movedImage],
  ['failed', postedImage, movedImage],
]) test('graphic evidence fails closed for ' + name, async t => {
  const { result } = await sendSymbol(t, name, [draftImage, after, stable]);
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
});

for (const [scenario, reason] of [
  ['preexisting', 'the cited symbol already existed'],
  ['disappears', 'the symbol disappears during the recheck'],
  ['failed', 'the screen reports a failed send'],
]) {
  test('visual completion cannot confirm a send when ' + reason, async t => {
    const { result } = await sendSymbol(t, scenario);
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  });
}
