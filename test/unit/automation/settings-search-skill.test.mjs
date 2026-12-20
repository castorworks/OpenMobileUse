import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { SkillCatalog } from '../../../dist/automation/workflows/catalog.js';
import { skillFixtures } from '../../helpers/skill-fixtures.mjs';

const catalog = new SkillCatalog(join(skillFixtures, 'missing'), skillFixtures);
const skillId = 'omu.settings-search';
const fieldRoles = { android: 'android.widget.EditText', harmony: 'SearchField', ios: 'XCUIElementTypeSearchField' };
const example = async name => JSON.parse(await readFile(new URL('../../../examples/' + name, import.meta.url), 'utf8'));
const { targets } = await example('scripts/settings-search.json');

for (const [platform, role] of Object.entries(fieldRoles)) {
  test(platform + ' discovers the Settings editor for specific search requests', async () => {
    for (const query of ['打开设置搜索框', '在设置里搜索「铃声」', 'Open Settings search', 'search in Settings for ringtone']) {
      const [first] = await catalog.discover(platform, query);
      assert.equal(first?.id, skillId, query);
      assert.equal(first.version, 1);
    }
    for (const query of ['打开设置', '请在微信中搜索联系人', 'Open Settings', 'search my messages'])
      assert.ok(!(await catalog.discover(platform, query)).some(s => s.id === skillId), query);
  });

  test(platform + ' opens the Settings editor without typing and rejects an unverified result', async t => {
    // The test phone produces a stable page immediately. Expire the wait on the first mismatched read.
    let now = Date.now();
    t.mock.method(Date, 'now', () => now += 10000);
    const [item] = await catalog.discover(platform, '打开设置搜索框');
    const doc = await catalog.resolve(item.id, item.version, platform, item.fingerprint);
    const script = await compileScript(doc, platform);
    const { actions: [entry], checkpoints: [ready] } = await example('tasks/agent-open-search-' + platform + '.json');
    const button = {
      id: entry.step.id, role: 'Button', enabled: true, labels: ['搜索'],
      bounds: { x: 20, y: 30, width: 80, height: 30 },
    };
    const field = { ...button, id: targets.editor[platform].id, role, editable: true, value: '原有内容' };
    const extra = platform === 'ios' ? [{ ...button, id: ready.target.id, role: 'XCUIElementTypeButton', labels: ['取消'] }] : [];

    async function run(controls, app = ready.app) {
      const writes = [];
      const view = { app: 'example.home', window: 'main', width: 320, height: 640, rotation: 0, controls: [] };
      const device = {
        snapshot: async () => structuredClone(view),
        foregroundApp: async () => view.app,
        async launch(step) {
          writes.push(step.app);
          view.controls = [button];
          view.app = entry.app;
          return view.app;
        },
        async perform(step, _view, node) {
          writes.push([step.kind, node.id]);
          view.app = app;
          view.controls = controls;
        },
      };
      const result = await executeRound(device, platform + ':test', { script }, new AbortController().signal);
      assert.deepEqual(writes, ['settings', ['tap', entry.step.id]]);
      return result.status;
    }

    assert.equal(await run([field, ...extra]), 'succeeded');
    assert.equal(await run([button]), 'failed');
    assert.equal(await run([{ ...field, role: 'Text' }, ...extra]), 'failed');
    assert.equal(await run([field, ...extra], 'example.unrelated'), 'failed');
    if (platform === 'ios') assert.equal(await run([field]), 'failed');
  });
}
