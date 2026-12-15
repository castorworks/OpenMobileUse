import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runConversation } from '../../dist/ai/conversation/conversation.js';
import { compileScript, executeRound } from '../../dist/automation/runner.js';

export const platforms = ['android', 'ios', 'harmony'];

// Both hosts see the same normalized phone. No service, driver or model is contacted.
function phone() {
  const taps = [];
  return {
    taps,
    async snapshot() {
      const control = taps.length
        ? { id: 'shelf', labels: ['My books'], role: 'Text' }
        : { id: 'open', labels: ['打开书架'], role: 'Button' };
      return {
        app: 'example.reader', window: 'main', width: 400, height: 800, rotation: 0,
        controls: [{
          ...control, enabled: true, editable: false, focused: false, secret: false,
          bounds: { x: 40, y: 40, width: 250, height: 50 },
        }],
      };
    },
    async perform(step, _view, node) {
      assert.equal(step.kind, 'tap');
      taps.push(node.id);
    },
  };
}

export async function record(platform) {
  const device = phone();
  const steps = [];
  const decide = async (messages, _tools, _deadline, count) => {
    count();
    const { controls: [control], observationId } = JSON.parse(messages.at(-1).content);
    const tap = control.id === 'open';
    const args = tap ? { target: control.ref } : { evidence: control.ref, message: control.label };
    return {
      role: 'assistant', content: null,
      tool_calls: [{
        id: observationId, type: 'function', function: {
          name: tap ? 'tap' : 'finish', arguments: JSON.stringify({ observationId, ...args }),
        },
      }],
    };
  };
  const result = await runConversation(
    device, platform + ':record', platform, [{ user: '打开书架' }], decide,
    AbortSignal.timeout(5000), async step => steps.push(step), () => {}, () => true,
  );
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.taps, ['open']);
  assert.deepEqual(steps.map(step => step.action), ['tap', 'check']);
  return { platform, steps };
}

export async function replay(recording, platform) {
  assert.equal(recording.platform, platform);
  const device = phone();
  const script = await compileScript(recording, platform);
  const result = await executeRound(device, platform + ':replay', { script }, AbortSignal.timeout(5000));
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.taps, ['open']);
  assert.deepEqual(result.steps.map(step => step.action), ['tap', 'check']);
}

export async function replayLegacy() {
  const legacy = await readFile(new URL('../fixtures/legacy-recording-v2.json', import.meta.url), 'utf8');
  await replay(JSON.parse(legacy), 'android');
}
