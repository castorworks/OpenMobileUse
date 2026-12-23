import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { RunResults } from '../../../dist/service/runs/results.js';

const button = (id, label) => ({
  id, labels: [label], role: 'Button', bounds: { x: 10, y: 10, width: 80, height: 24 },
  enabled: true, clickable: true, editable: false, secret: false,
});

async function chat(message, { platform = 'android', controls = [], stale, failure, full, prior = [] } = {}) {
  let reads = 0;
  const writes = [], saved = [], requests = [];
  const device = {
    snapshot: async () => ({
      app: 'example.reader', window: ++reads > 1 && stale ? 'other' : 'main',
      width: 100, height: 200, rotation: 0, controls: writes.length ? [] : controls,
    }),
    async perform(step) {
      writes.push(step.kind);
      if (failure) throw Error(failure + ': private detail');
    },
  };
  const decide = async (messages, tools, _deadline, count) => {
    requests.push({ messages, tools });
    count();
    const { observationId } = JSON.parse(messages.at(-1).content);
    if (observationId === 'intent') return { role: 'assistant', content: null, tool_calls: [{
      id: 'intent', type: 'function', function: { name: 'classify_intent', arguments: JSON.stringify({
        observationId, mode: 'observe', input: 'deny', scope: 'restricted', effects: [],
      }) },
    }] };
    return { role: 'assistant', content: null, tool_calls: [{ id: 'finish', type: 'function',
      function: { name: 'finish', arguments: JSON.stringify({ observationId, completion: 'complete', evidence: 'foreground', message: 'Done' }) } }] };
  };
  const result = await runConversation(device, platform + ':test', platform, [...prior, { user: message }], decide,
    AbortSignal.timeout(4000), async step => saved.push(step), () => {}, () => !full);
  return { result, requests, writes, saved };
}

for (const platform of ['android', 'harmony', 'ios']) {
  test(platform + ' verifies a requested popup or ad dismissal locally and saves a single demonstration action', async () => {
    for (const [query, label, action] of [['关闭弹窗', '关闭', 'dismissPopup'], ['Skip the ad', 'Skip ad', 'skipAd']]) {
      const { result, requests, writes, saved } = await chat(query, { platform, controls: [button('popup-close', label)] });
      assert.equal(result.status, 'succeeded', result.reason);
      assert.deepEqual(requests, []);
      assert.deepEqual(writes, ['tap']);
      assert.deepEqual(saved, [{ action, inApp: 'example.reader' }]);
    }
  });
}

test('a local command never guesses a target, retries an uncertain action, or asks the model to take over', async () => {
  const controls = [button('popup-close', '关闭')];
  for (const [options, reason] of [
    [{ stale: true }, 'STALE_OBSERVATION'], [{ full: true }, 'RECORDING_FULL'],
    [{ controls: [button('close', '关闭')] }, 'POPUP_TARGET_UNAVAILABLE'],
    [{ controls: [button('popup-left', '关闭'), button('popup-right', '关闭')] }, 'POPUP_TARGET_UNAVAILABLE'],
    [{ failure: 'ACTION_OUTCOME_UNKNOWN' }, 'ACTION_OUTCOME_UNKNOWN'],
  ]) {
    const { result, requests, writes, saved } = await chat('关闭弹窗', { controls, ...options });
    assert.equal(result.reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
    assert.deepEqual(requests, []);
    assert.deepEqual(writes, options.failure ? ['tap'] : []);
    assert.deepEqual(saved, []);
  }
});

test('legacy commands and their arguments never enter the provider history', async () => {
  const command = 'run demo.old@1 {"value":"private data"}';
  const blocked = await chat(command);
  assert.equal(blocked.result.reason, 'UNSUPPORTED_COMMAND');
  assert.deepEqual(blocked.requests, []);
  const prior = [{ user: command, assistant: 'private reply' }, { user: '运行脚本「私人」' },
    { user: 'Transfer current text to private in maps' }];
  const { requests, result } = await chat('What is on the screen?', { prior });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.doesNotMatch(JSON.stringify(requests), /private|私人|run_skill|demo\.old|lastSkill/);
});

test('a failed demonstration write rolls back the conversation entry', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE conversation(step);');
  const results = new RunResults({
    db,
    transaction(fn) {
      db.exec('BEGIN');
      try { fn(); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  }, {}, {
    recordConversationStep({ step }) {
      db.prepare('INSERT INTO conversation VALUES (?)').run(step.action);
      throw Error('WRITE_FAILED');
    },
  });
  assert.throws(() => results.confirm({ id: 'run' }, { conversation: { id: 'chat', turn: 1 } },
    { action: 'tap' }), /RECORDING_WRITE_FAILED/);
  assert.deepEqual(db.prepare('SELECT * FROM conversation').all(), []);
});
