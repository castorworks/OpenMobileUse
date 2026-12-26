import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTokenUsage, readTokenUsage } from '../../../dist/shared/usage.js';
import { agentMetrics, runAndWait } from '../../../dist/cli/runs.js';

const first = Object.freeze({
  reportedCalls: 2, promptTokens: 80, completionTokens: 8, cachedTokens: 20, cacheMissTokens: 60,
});
const second = { reportedCalls: 1, promptTokens: 6, completionTokens: 0, cacheMissTokens: 6 };
const total = { reportedCalls: 3, promptTokens: 86, completionTokens: 8, cacheMissTokens: 66 };

test('token aggregation retains independently covered cache counters and ignores missing receipts', () => {
  assert.equal(mergeTokenUsage([]), undefined);
  assert.equal(mergeTokenUsage([undefined, undefined]), undefined);
  assert.deepEqual(mergeTokenUsage([undefined, first, second]), total);
  assert.deepEqual(mergeTokenUsage([second, undefined, first]), total);
  assert.deepEqual(mergeTokenUsage([undefined, first, undefined]), first);
  assert.deepEqual(readTokenUsage({ ...first, private: 'metadata' }), first);
  for (const reportedCalls of [0, -1, 1.5, '1', null]) {
    assert.equal(readTokenUsage({ ...first, reportedCalls }), undefined);
  }
  assert.equal(mergeTokenUsage([first, { ...second, promptTokens: Number.MAX_SAFE_INTEGER }]), undefined);
});

test('agent rounds and chat continuations retain partial token coverage separately from model call counts', async () => {
  const rounds = [{ modelCalls: 3, tokenUsage: first }, { modelCalls: 1 }, { modelCalls: 2, tokenUsage: second }];
  assert.deepEqual(agentMetrics(rounds), { modelCalls: 6, tokenUsage: total });
  assert.deepEqual(agentMetrics([...rounds, {}]), { tokenUsage: total });
  const api = {
    submitRun: async () => ({ id: '0', status: 'queued' }),
    waitRun: async (_id, { onRun }) => {
      const runs = rounds.map((result, index) => ({ id: String(index), kind: 'chat', result,
        status: index === 2 ? 'succeeded' : 'failed' }));
      runs.forEach(onRun);
      return runs.at(-1);
    },
  };
  const { chain } = await runAndWait(api, { kind: 'chat' });
  assert.equal(chain.modelCalls, 6);
  assert.deepEqual(chain.tokenUsage, total);
  assert.deepEqual(chain.segments.map(part => part.tokenUsage), [first, undefined, second]);
});
