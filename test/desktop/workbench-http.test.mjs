import assert from 'node:assert/strict';
import { intentReply } from '../helpers/intent.mjs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ApiClient, terminalRunStatus } from '../../dist/api/client.js';
import { createApiServer } from '../../dist/api/server.js';
import { withDevice } from '../../dist/devices/session.js';
import { Workbench } from '../../desktop/main/workbench/workbench.mjs';

test('Desktop uses the real HTTP service for device work and leaves an active run intact on exit', { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-workbench-http-'));
  const previousStateDirectory = process.env.OMU_STATE_DIR;
  process.env.OMU_STATE_DIR = directory;
  const token = 'workbench-integration-token';
  const png = await sharp({ create: { width: 100, height: 200, channels: 3, background: '#224466' } }).png().toBuffer();
  const view = {
    app: 'example.settings', window: 'settings', width: 100, height: 200, rotation: 0,
    controls: [{
      id: 'settings', role: 'Button', labels: ['Settings'],
      bounds: { x: 12, y: 20, width: 60, height: 15 },
      enabled: true, editable: false, focused: false, secret: false,
    }],
  };
  const target = {
    id: 'fixture-phone', platform: 'harmony', model: 'Fixture phone', available: true, connection: 'usb',
  };
  const running = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  let waitForModel = false;
  let loseReceipt = false;
  let changingPreview = false;
  let previewTick = 0;
  let taps = 0;
  let screenState;
  const preparation = [];
  const noop = async () => {};
  const drivers = {
    discover: async (platform) => platform === 'harmony' ? [target] : [],
    status: async (platform) => ({ platform, available: platform === 'harmony' }),
    open: async (_target, dispatch) => ({
      device: {
        screen: screenState && {
          getLockState: async () => screenState,
          wakeScreen: () => dispatch('wakeScreen', async () => {
            preparation.push('wake');
            screenState = { ...screenState, power: 'awake' };
          }),
          dismissLockScreen: () => dispatch('dismissLockScreen', async () => {
            preparation.push('swipe');
            screenState = { ...screenState, lock: 'unlocked' };
          }),
        },
        snapshot: async () => changingPreview ? {
          ...view, controls: [{ ...view.controls[0], labels: [String(++previewTick)] }],
        } : view,
        screenshot: async () => png,
        foregroundApp: async () => view.app,
        perform: async (step) => dispatch(step.kind, async () => {
          assert.equal(step.kind, 'tap');
          taps++;
          if (loseReceipt) {
            view.window = 'details';
            throw Error('driver timeout');
          }
        }),
        observe: async () => ({ page: 'other' }),
        close: noop, launch: noop, back: noop, move: noop,
      },
      close: noop,
    }),
    close: noop,
  };
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const classification = intentReply(body);
    if (classification) return response.end(JSON.stringify(classification));
    if (!body.tools?.length) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
        role: 'assistant', content: '---\nname: Settings\ndescription: Check settings page\nplatforms: [harmony]\n---\nCheck the active screen.',
      } }] }));
      return;
    }
    if (waitForModel) {
      running.resolve();
      await unblock.promise;
    }
    const observation = JSON.parse(body.messages.findLast((entry) => entry.role === 'user').content);
    const args = {
      evidence: observation.controls[0].ref, message: '设置已打开。', observationId: observation.observationId,
    };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', tool_calls: [{ id: 'call', type: 'function', function: {
        name: 'finish', arguments: JSON.stringify({ ...args, completion: 'complete' }),
      } }],
    } }] }));
  });
  let service, workbench;
  t.after(async () => {
    unblock.resolve();
    await workbench?.shutdown();
    await service?.close();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    if (previousStateDirectory === undefined) delete process.env.OMU_STATE_DIR;
    else process.env.OMU_STATE_DIR = previousStateDirectory;
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  service = await createApiServer({
    directory, port: 0, bootstrapToken: token, drivers,
    profiles: [{
      id: 'fixture', config: { baseURL: 'http://127.0.0.1:' + model.address().port, model: 'fixture-model' },
    }],
  });
  const acknowledgementViews = [];
  const api = new ApiClient({ baseURL: service.url, token, fetch: async (url, options) => {
    if (url.pathname === '/api/runs' && options.method === 'POST')
      assert.equal(JSON.parse(options.body).input.reconcilePendingActions, undefined);
    if (url.pathname.endsWith('/ack')) {
      if (!acknowledgementViews.length) view.window = 'updated';
      acknowledgementViews.push(JSON.parse(options.body).observationId);
    }
    return fetch(url, options);
  } });
  const finished = new Map();
  workbench = new Workbench((event) => {
    if (event.type === 'run' && terminalRunStatus(event.record.status)) finished.set(event.record.id, event.record);
  }, { api, preferences: { config: () => ({ local: false, model: 'fixture', useImages: false }) } });
  for (const kind of ['launch', 'swipe', 'tap', 'tap']) {
    await assert.rejects(withDevice(target, randomUUID(), dispatch => dispatch(kind, async () => {
      throw Error('old driver timeout');
    })), /ACTION_OUTCOME_UNKNOWN/);
  }
  const { devices: [device] } = await workbench.devices();
  assert.equal(device.model, 'Fixture phone');
  assert.ok(device.needsReview);
  changingPreview = true;
  const { frame: movingFrame, unconfirmed } = await workbench.refresh(device.id);
  assert.match(movingFrame.image, /^data:image\/png;base64,/);
  assert.equal(movingFrame.controlsChangedDuringCapture, true);
  assert.equal(movingFrame.observationId, undefined);
  assert.equal(unconfirmed.length, 4);
  assert.equal((await api.json('/api/devices/' + device.id)).needsReview, true);
  assert.deepEqual(acknowledgementViews, []);
  changingPreview = false;
  const stable = await workbench.refresh(device.id);
  assert.deepEqual(stable.unconfirmed, unconfirmed);
  assert.deepEqual(acknowledgementViews, []);
  // The phone changes while the operator is reviewing it. Do not silently
  // capture a replacement observation or acknowledge any other pending write.
  await assert.rejects(workbench.acknowledgeAction(device.id, unconfirmed[0].id, stable.frame.observationId),
    error => error.code === 'STALE_OBSERVATION');
  assert.deepEqual(acknowledgementViews, [stable.frame.observationId]);
  const reviewed = await workbench.refresh(device.id);
  assert.deepEqual(reviewed.unconfirmed, unconfirmed);
  for (const item of reviewed.unconfirmed)
    await workbench.acknowledgeAction(device.id, item.id, reviewed.frame.observationId);
  assert.equal((await api.json('/api/devices/' + device.id)).needsReview, false);
  screenState = { power: 'asleep', lock: 'swipe' };
  const { frame: locked } = await workbench.refresh(device.id);
  assert.equal(locked.blockedReason, 'DEVICE_LOCKED');
  assert.deepEqual(locked.screenState, screenState);
  assert.deepEqual(preparation, []);
  const prepare = { action: 'ensureDeviceReady' };
  const ready = await workbench.action(device.id, prepare);
  assert.equal(ready.result.status, 'succeeded');
  assert.equal(ready.frame.blockedReason, undefined);
  assert.equal(ready.frame.screenState.lock, 'unlocked');
  assert.deepEqual(preparation, ['wake', 'swipe']);
  screenState = { power: 'awake', lock: 'authentication' };
  const challenge = await workbench.action(device.id, prepare);
  assert.equal(challenge.result.status, 'failed');
  assert.equal(challenge.frame.blockedReason, 'DEVICE_AUTH_REQUIRED');
  assert.deepEqual(preparation, ['wake', 'swipe']);
  screenState = undefined;
  const { frame } = await workbench.refresh(device.id);
  const tap = { action: 'tap', x: 0.3, y: 0.13 };
  const first = await workbench.action(device.id, tap, frame.observationId);
  assert.equal(first.result.action, 'tap');
  loseReceipt = true;
  const uncertain = await workbench.action(device.id, tap, first.frame.observationId);
  assert.equal(uncertain.result.status, 'failed');
  assert.equal(uncertain.result.reason, 'ACTION_OUTCOME_UNKNOWN');
  assert.ok(uncertain.frame.observationId);
  assert.notEqual(uncertain.frame.observationId, first.frame.observationId);
  assert.equal(taps, 2);
  assert.equal(uncertain.unconfirmed.length, 1);
  assert.equal((await api.json('/api/devices/' + device.id)).needsReview, true);
  assert.equal(acknowledgementViews.length, 5);
  await workbench.acknowledgeAction(device.id, uncertain.unconfirmed[0].id, uncertain.frame.observationId);
  assert.equal((await api.json('/api/devices/' + device.id)).needsReview, false);
  assert.equal(acknowledgementViews.at(-1), uncertain.frame.observationId);
  assert.equal(taps, 2);
  loseReceipt = false;

  const chatRun = await workbench.start(device.id, 'chat', { message: '核对应用已打开' });
  await workbench.watchers.get(chatRun)?.done;
  const chatResult = finished.get(chatRun);
  assert.equal(chatResult.result.answer, '设置已打开。');
  const chat = await workbench.conversation(device.id, chatResult.chatId);
  assert.equal(chat.turns[0].assistant, '设置已打开。');
  assert.equal(chat.turns[0].status, 'succeeded');
  assert.equal(chat.turns[0].events, undefined);
  assert.equal((await workbench.runDetails(device.id, chat.turns[0].runId)).result.answer, '设置已打开。');
  assert.ok(chat.revision);
  assert.equal(chat.stepCount, 1);
  const draft = await workbench.learnGuide({ conversationId: chat.id, goal: '检查设置' });
  assert.match(draft.markdown, /Check the active screen/);
  const saved = await workbench.saveGuide(draft);
  assert.equal(saved.name, 'Settings');
  const history = await workbench.history(device.id);
  assert.equal(history.history[0].id, chatRun);
  assert.equal(history.history[0].summaryOnly, true);

  waitForModel = true;
  const active = await workbench.start(device.id, 'chat', {
    message: '核对应用已打开', guideRef: { id: saved.id, version: saved.version },
  });
  await running.promise;
  await workbench.shutdown();
  assert.equal((await api.getRun(active)).status, 'running');
  unblock.resolve();
  assert.equal((await api.waitRun(active)).status, 'succeeded');
  assert.equal((await api.json('/healthz')).status, 'ok');
  assert.equal(taps, 2);
});
