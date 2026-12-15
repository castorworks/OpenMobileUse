import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';
import { bundledSkills } from '../../../dist/paths.js';
import { RunResults } from '../../../dist/service/runs/results.js';
import { conversationSkills } from '../../../dist/service/runs/workflows.js';

const signal = new AbortController().signal;
const candidate = { id: 'test.script', version: 1, title: 'Script', platforms: ['android'] };
const tap = { action: 'tap', x: 0.25, y: 0.5 };
const view = { app: 'example.app', window: 'main', width: 100, height: 100, rotation: 0, controls: [] };
const guard = { action: 'check', inApp: view.app };

function fixture({ platform = 'android', remaining = 1000, record = true } = {}) {
  const writes = [], events = [], progress = [], saved = [];
  const controller = new AbortController();
  const device = {
    page: 'other',
    async snapshot() { return view; },
    async observe() {
      assert.equal(this, device);
      return { page: this.page, marker: this.page, bluetooth: this.page === 'bluetooth' ? false : undefined };
    },
    async move(action) {
      assert.equal(this, device);
      writes.push(action);
      this.page = action === 'forward' ? 'bluetooth' : 'home';
    },
    async perform(step) { writes.push(step.kind); },
    close: assert.fail, launch: assert.fail, back: assert.fail, foregroundApp: assert.fail, screenshot: assert.fail,
  };
  const state = {
    read: true, active: true,
    discover: async () => [candidate],
    resolve: async () => ({ steps: [tap] }),
    verify: async () => {},
  };
  const row = { id: 'chat-run', deviceId: 'phone', principal: JSON.stringify({ subject: 'alice' }) };
  const skills = conversationSkills({
    run: { device, platform, row, signal: controller.signal },
    check() { if (!state.active) throw Error('CANCELLED'); },
    resources: {
      chatSkills(principal, os) {
        assert.equal(principal.subject, 'alice');
        assert.equal(os, platform);
        if (state.read) return { discover: state.discover, resolve: state.resolve };
      },
    },
    results: {
      roundSteps(id, steps) { assert.equal(id, row.id); events.push(...steps); },
    },
    recording: record ? { remaining: () => remaining, confirm: steps => saved.push(...steps) } : undefined,
    progress: item => progress.push(item),
  });
  const run = (skill = candidate, bounded = signal) => skills.run(skill, bounded, state.verify);
  return { state, skills, run, device, controller, writes, events, progress, saved };
}

test('bundled Bluetooth runs in the chat session and replays between ordinary guards with Bluetooth off', async () => {
  const catalog = new SkillCatalog(join(bundledSkills, 'missing'), bundledSkills);
  for (const platform of ['android', 'ios', 'harmony']) {
    const f = fixture({ platform });
    let resolutions = 0;
    f.state.discover = query => catalog.discover(platform, query);
    f.state.resolve = item => {
      resolutions++;
      return catalog.resolve(item.id, item.version, platform, item.fingerprint);
    };
    const choices = await f.skills.discover('检查蓝牙状态');
    const skill = choices.find(item => item.id === 'omu.bluetooth' && item.version === 1);
    assert.ok(skill);
    assert.equal(resolutions, 0);
    assert.deepEqual(await f.run(skill), { steps: 6, bluetooth: false });
    assert.equal(resolutions, 1);
    assert.equal(f.device.page, 'home');
    assert.equal(f.events.length, 6);
    assert.ok(f.progress.some(item => item.phase === 'verification' && item.bluetooth === false));
    assert.equal(f.saved.length, 6);
    assert.deepEqual(f.saved[0], { action: 'launchApp', app: 'settings' });
    assert.ok(f.saved.every(step => !('skillId' in step) && !('inApp' in step)));
    const original = f.writes.splice(0);
    const script = await compileScript({ platform, steps: [guard, ...f.saved, guard] }, platform);
    const result = await executeRound(f.device, platform + ':phone', { script }, signal);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.final, false);
    assert.deepEqual(result.steps.map(step => step.index), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(f.writes, original);
    const twice = await compileScript({ platform, steps: [...f.saved, ...f.saved] }, platform);
    f.writes.length = 0;
    assert.equal((await executeRound(f.device, platform + ':phone', { script: twice }, signal)).status, 'succeeded');
    assert.deepEqual(f.writes, [...original, ...original]);
    await assert.rejects(compileScript({ steps: [guard, ...f.saved.slice(0, -1), tap] }, platform),
      /INVALID_BLUETOOTH_STEP/);
  }
});

test('workflow recordings resolve selectors, retain guards and omit other platforms and private fields', async () => {
  const f = fixture();
  const control = { id: 'title', labels: ['Title'], role: 'Text', bounds: { x: 1, y: 1, width: 20, height: 20 } };
  f.device.snapshot = async () => ({ ...view, controls: [control] });
  f.state.resolve = async () => ({
    targets: { header: { android: { id: 'title' }, ios: { label: 'private' } } },
    steps: [
      { action: 'input', text: 'private', platforms: ['ios'] },
      { ...guard, target: 'header', reading: { label: 'Title' }, platforms: ['android'] }, tap,
    ],
  });
  assert.deepEqual(await f.run(), { steps: 2 });
  assert.deepEqual(f.saved, [{ ...guard, id: 'title', reading: { label: 'Title' } }, tap]);
  const script = await compileScript({ platform: 'android', steps: f.saved }, 'android');
  assert.equal((await executeRound(f.device, 'android:phone', { script }, signal)).status, 'succeeded');
  assert.deepEqual(f.writes, ['tap', 'tap']);
});

test('permission and active run are checked at discovery, after resolution, after verification and before later actions', async () => {
  const f = fixture();
  f.state.read = false;
  assert.deepEqual(await f.skills.discover('find'), []);
  f.state.read = true;
  assert.deepEqual(await f.skills.discover('find'), [candidate]);
  f.state.read = false;
  f.state.resolve = assert.fail;
  await assert.rejects(f.run(), /FORBIDDEN/);
  f.state.read = true;
  f.state.resolve = async () => { f.state.read = false; return { steps: [tap] }; };
  await assert.rejects(f.run(), /FORBIDDEN/);
  f.state.read = true;
  f.state.resolve = async () => ({ steps: [tap, tap] });
  f.state.verify = async () => { f.state.active = false; };
  await assert.rejects(f.run(), /CANCELLED/);
  assert.deepEqual(f.writes, []);
  f.state.active = true;
  f.state.verify = async () => {};
  f.device.perform = async () => { f.writes.push('tap'); f.state.read = false; };
  await assert.rejects(f.run(), /FORBIDDEN/);
  assert.deepEqual(f.writes, ['tap']);
  assert.deepEqual(f.saved, []);
});

test('recording capacity includes the final chat check and record:false skips the recording budget', async () => {
  const full = fixture({ remaining: 1 });
  await assert.rejects(full.run(), /RECORDING_FULL/);
  assert.deepEqual(full.writes, []);
  const off = fixture({ remaining: 0, record: false });
  assert.deepEqual(await off.run(), { steps: 1 });
  assert.deepEqual(off.writes, ['tap']);
  assert.deepEqual(off.saved, []);
});

test('aborts, stale verification and failed operations stop the workflow without publishing a prefix', async () => {
  for (const code of ['RUN_TIMEOUT', 'CANCELLED', 'STALE_OBSERVATION', 'ACTION_OUTCOME_UNKNOWN']) {
    const f = fixture();
    const bounded = new AbortController();
    f.state.resolve = async () => ({ steps: [tap, tap] });
    if (code === 'STALE_OBSERVATION') f.state.verify = async () => { throw Error(code); };
    f.device.perform = async () => {
      f.writes.push('tap');
      if (code === 'RUN_TIMEOUT') f.controller.abort(Error(code));
      else if (code === 'CANCELLED') bounded.abort(Error(code));
      else throw Error(code + ': private data');
    };
    await assert.rejects(f.run(candidate, bounded.signal), { message: code });
    assert.equal(f.writes.length, code === 'STALE_OBSERVATION' ? 0 : 1);
    assert.deepEqual(f.saved, []);
  }
});

test('failed workflow batch rolls back the conversation and the run recording together', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE service_confirmed_steps(runId, sequence, body); CREATE TABLE conversation(step);');
  const data = {
    db,
    transaction(fn) {
      db.exec('BEGIN');
      try { fn(); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const results = new RunResults(data, {}, {
    recordConversationStep({ step }) {
      if (step.action === 'tap') throw Error('WRITE_FAILED');
      db.prepare('INSERT INTO conversation VALUES (?)').run(step.action);
    },
  });
  assert.throws(() => results.confirmSteps({ id: 'run' }, { conversation: { id: 'chat', turn: 1 } },
    [guard, tap]), /RECORDING_WRITE_FAILED/);
  assert.deepEqual(db.prepare('SELECT * FROM service_confirmed_steps').all(), []);
  assert.deepEqual(db.prepare('SELECT * FROM conversation').all(), []);
});
