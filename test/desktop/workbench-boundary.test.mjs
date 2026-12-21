import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

test('Desktop rejects executable scripts before contacting the service', async t => {
  const api = new ApiClient({ token: 'token', fetch: async () => assert.fail('unexpected request') });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  for (const name of ['scripts', 'skills', 'draftSkill', 'exportSkill', 'importSkill', 'validateSkill'])
    assert.equal(workbench[name], undefined);
  await assert.rejects(workbench.start('phone', 'script', { id: 'saved' }), /UNKNOWN_TASK/);
});

test('Desktop can diagnose a missing service without a token', async (t) => {
  const api = new ApiClient({ token: '', fetch: async () => { throw Error('offline'); } });
  const workbench = new Workbench(() => {}, { api });
  t.after(() => workbench.shutdown());
  assert.deepEqual((await workbench.diagnoseService()).map((check) => check.status), [
    'API_UNREACHABLE', 'API_UNREACHABLE', 'API_TOKEN_REQUIRED',
  ]);
});
