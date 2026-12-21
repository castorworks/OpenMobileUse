import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiClient } from '../../dist/api/client.js';
import { createApiServer } from '../../dist/api/server.js';

test('manual input and prior text remain in the temporary learning receipt only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omu-demo-http-'));
  const previous = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = root;
  const writes = ['原始输入'];
  const noop = async () => {};
  const drivers = {
    discover: async platform => platform === 'android'
      ? [{ id: 'mock', platform, model: 'Fixture', available: true, connection: 'usb' }] : [],
    status: async platform => ({ platform, available: platform === 'android' }),
    open: async (_target, dispatch) => ({
      device: {
        snapshot: async () => ({
          app: 'demo.app', window: 'search', width: 200, height: 400, rotation: 0,
          controls: [{
            id: 'query', labels: ['Search'], role: 'EditText', enabled: true, editable: true,
            secret: false, focused: true, value: writes.at(-1) ?? '', bounds: { x: 10, y: 30, width: 100, height: 25 },
          }],
        }),
        perform: async step => dispatch(step.kind, async () => { writes.push(step.text); }),
        close: noop, launch: noop, back: noop, observe: noop, move: noop, foregroundApp: noop, screenshot: assert.fail,
      }, close: noop,
    }),
    close: noop,
  };
  const token = randomUUID();
  let service;
  t.after(async () => {
    await service?.close();
    if (previous === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  service = await createApiServer({ directory: join(root, 'api'), port: 0, bootstrapToken: token, drivers, profiles: [] });
  const api = new ApiClient({ baseURL: service.url, token });
  const { items: [{ id: deviceId }] } = await api.json('/api/devices');
  const run = async (kind, input) => {
    const { id } = await api.submitRun({ kind, deviceId, input });
    return api.waitRun(id, { intervalMs: 10, signal: AbortSignal.timeout(5000) });
  };
  const recorded = await run('step', { recordSkill: true, step: { action: 'input', text: '私有草稿', replace: true } });
  assert.equal(recorded.status, 'succeeded', recorded.reason);
  assert.deepEqual(recorded.result.skillStep, { action: 'input', text: '私有草稿', replace: true, inApp: 'demo.app',
    id: 'query', role: 'EditText', reading: { value: '原始输入' } });
  assert.deepEqual(recorded.artifacts, []);
  const storage = new DatabaseSync(join(root, 'api', 'service.sqlite'), { readOnly: true });
  try {
    const row = storage.prepare('SELECT request,job,result FROM service_runs WHERE id=?').get(recorded.id);
    assert.doesNotMatch(JSON.stringify(row), /私有草稿|原始输入|skillStep/);
  } finally { storage.close(); }
});
