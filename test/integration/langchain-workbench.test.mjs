import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import sharp from 'sharp';
import { androidWorkbench } from '../helpers/http-workbench.mjs';

class ReaderModel extends BaseChatModel {
  toolsSeen = [];
  _llmType() { return 'offline-reader'; }
  bindTools(tools) { return this.withConfig({ tools }); }
  async _generate(messages, { tools }) {
    const { observationId, controls } = JSON.parse(messages.findLast(HumanMessage.isInstance).content);
    this.toolsSeen.push(tools.map(t => t.function.name));
    if (observationId === 'intent') {
      const args = { observationId, mode: 'read', input: 'deny', scope: 'restricted', effects: [] };
      const message = new AIMessage({ content: '', tool_calls: [{ id: 'intent', name: 'classify_intent', args }] });
      return { generations: [{ text: '', message }] };
    }
    const first = this.toolsSeen.length === 2;
    const args = first ? { target: controls[0].ref } : { completion: 'complete', message: 'Details', evidence: controls[0].ref };
    const message = new AIMessage({ content: '', tool_calls: [{
      id: observationId, name: first ? 'tap' : 'finish', args: { observationId, ...args },
    }] });
    return { generations: [{ text: '', message }] };
  }
}

test('a host-supplied LangChain profile drives desktop chat through HTTP with image permissions enforced', async t => {
  const actions = [];
  const image = await sharp({ create: { width: 100, height: 200, channels: 3, background: 'white' } }).png().toBuffer();
  const phone = {
    snapshot: async () => ({ app: 'demo.reader', window: 'main', width: 100, height: 200, rotation: 0,
      controls: [{ id: 'heading', labels: [actions.length ? 'Details' : 'Article'], role: 'Text',
        bounds: { x: 10, y: 10, width: 60, height: 20 }, enabled: true, clickable: true, editable: false, secret: false }] }),
    screenshot: async () => image, foregroundApp: async () => 'demo.reader',
    perform: async step => actions.push(step.kind),
  };
  const model = new ReaderModel({});
  const profile = { id: 'reader', config: { langChain: model, contextTokens: 32768 } };
  const { id, api, wb } = await androidWorkbench(t, phone, fetch, [profile]);
  const { modelProfiles } = await api.json('/api/capabilities');
  assert.deepEqual(modelProfiles, [{ id: 'reader', allowsImages: false }]);
  const message = 'Tap Article and check its title';
  await assert.rejects(api.submitRun({ deviceId: id, kind: 'chat',
    input: { message, modelProfile: 'reader', useImages: true } }), { code: 'MODEL_IMAGES_FORBIDDEN' });
  assert.deepEqual(model.toolsSeen, []);
  const runId = await wb.start(id, 'chat', { message });
  await wb.watchers.get(runId)?.done;
  const run = await api.getRun(runId);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.deepEqual(actions, ['tap']);
  assert.equal(model.toolsSeen.length, 3);
  assert.deepEqual(model.toolsSeen[0], ['classify_intent']);
  assert.ok(model.toolsSeen[1].includes('tap'));
  assert.ok(model.toolsSeen[2].includes('finish'));
});
