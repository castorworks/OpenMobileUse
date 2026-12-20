import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';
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

test('chat verifies the bundled Home workflow on each phone without recording a launcher-specific check', async () => {
  const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
  for (const platform of ['android', 'ios', 'harmony']) {
    const f = fixture({ platform });
    f.state.discover = query => catalog.discover(platform, query);
    f.state.resolve = item => catalog.resolve(item.id, item.version, platform, item.fingerprint);
    let app = view.app;
    const launcher = 'example.launcher';
    f.device.snapshot = async () => ({ ...view, app, controls: [{
      id: 'icon', role: 'Button', labels: ['Calendar'], enabled: true, bounds: { x: 10, y: 10, width: 20, height: 20 },
    }] });
    f.device.goHome = async () => {
      f.writes.push('home');
      app = launcher;
      return app;
    };
    f.device.foregroundApp = async () => app;
    const observations = [];
    const decide = async (messages, _tools, _deadline, count) => {
      count();
      const obs = JSON.parse(messages.at(-1).content);
      observations.push(obs);
      const [name, args] = observations.length === 1 ? ['run_skill', { skillId: 'omu.home', skillVersion: 1 }] :
        observations.length === 2 ? ['finish', { evidence: 'lastSkill', message: '已回到桌面。' }] :
          ['ask_user', { message: '请检查桌面。' }];
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: obs.observationId,
        function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
    };
    const result = await runConversation(f.device, platform + ':phone', platform, [{ user: '回到桌面' }],
      decide, signal, async step => f.saved.push(step), () => {}, () => true, undefined, false, undefined, undefined, f.skills);
    assert.equal(result.status, 'succeeded', result.reason);
    const [first, next] = observations;
    assert.ok(first.skills.some(skill => skill.id === 'omu.home' && skill.version === 1));
    assert.equal(next.app, launcher);
    assert.deepEqual(next.taskProgress.remaining, []);
    assert.deepEqual(next.lastSkill, { id: 'omu.home', version: 1, status: 'succeeded', steps: 1 });
    assert.deepEqual(f.writes, ['home']);
    assert.deepEqual(f.saved, [{ action: 'goHome' }]);
  }
});

test('a Home action followed by other workflow actions does not attest the final foreground', async () => {
  const f = fixture();
  f.state.resolve = async () => ({ steps: [{ action: 'goHome' }, tap] });
  f.device.goHome = f.device.foregroundApp = async () => 'example.launcher';
  assert.deepEqual(await f.run(), { steps: 2 });
});

test('bundled gestures use the intended edge or content area and never tap a control', async () => {
  const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
  for (const platform of ['android', 'ios', 'harmony']) {
    const f = fixture({ platform });
    f.state.resolve = item => catalog.resolve(item.id, item.version, platform, item.fingerprint);
    f.device.goHome = async () => { f.writes.push('home'); return view.app; };
    f.device.foregroundApp = async () => view.app;
    f.device.back = async () => f.writes.push('back');
    f.device.dismissKeyboard = async () => f.writes.push('hide');
    f.device.perform = async step => f.writes.push(step);
    async function perform(query, id) {
      const [skill] = await catalog.discover(platform, query);
      assert.equal(skill?.id, 'omu.' + id, platform + ' ' + query);
      f.writes.length = f.saved.length = 0;
      const receipt = await f.run(skill);
      assert.equal(receipt.needsScreen, id === 'dismiss-keyboard' ? undefined : true);
      return f.writes;
    }

    assert.deepEqual(await perform('收起键盘', 'dismiss-keyboard'), ['hide']);
    if (platform !== 'ios') assert.deepEqual(await perform('返回上一页', 'back'), ['back']);
    for (const [query, id, edge, direction, viaHome] of [
      ['打开通知中心', 'notifications', 'left', 'down'],
      ['打开控制中心', 'control-center', 'right', 'down'],
      ['下拉刷新', 'pull-to-refresh', 'content', 'down'],
      platform === 'android' ? ['打开应用抽屉', 'app-drawer', 'content', 'up', true] :
        ['打开桌面搜索', 'system-search', 'content', 'down', true],
      ...(platform === 'ios' ? [['底边上滑控制中心', 'control-center-button', 'bottom', 'up']] : []),
    ]) {
      const writes = await perform(query, id);
      const swipe = writes.at(-1);
      assert.equal(swipe.kind, 'swipe');
      assert.deepEqual(writes.slice(0, -1), viaHome ? ['home'] : []);
      assert.equal(swipe.from.x, swipe.to.x);
      assert.ok(direction === 'up' ? swipe.to.y < swipe.from.y : swipe.to.y > swipe.from.y);
      if (edge === 'left') assert.ok(swipe.from.y === 0 && swipe.from.x < 0.3);
      if (edge === 'right') assert.ok(swipe.from.y === 0 && swipe.from.x > 0.7);
      if (edge === 'bottom') assert.equal(swipe.from.y, 1);
      if (edge === 'content') assert.ok(swipe.from.y > 0.1 && swipe.from.y < 0.9);
      assert.deepEqual(f.saved.map(s => s.action), viaHome ? ['goHome', 'swipe'] : ['swipe']);
    }
  }
});

test('bundled Bluetooth runs in the chat session and replays between ordinary guards with Bluetooth off', async () => {
  const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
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
