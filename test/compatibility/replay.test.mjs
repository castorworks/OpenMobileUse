import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { EOL } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareReplay, replayRecording } from '../../dist/automation/recording/replay.js';
import { recordStep } from '../../dist/automation/recording/step.js';

// Travel with SKILL.md in the host-pair CI artifact. The source host is part
// of a test label only. Recordings have no host-specific fields or paths.
const { OMU_TEST_EXPORT_GUIDES: output, OMU_TEST_IMPORT_GUIDES: input, OMU_TEST_GUIDE_PRODUCER: producer } = process.env;
const page = control => ({ app: 'example.notes', window: 'main', width: 320, height: 640, rotation: 0, controls: [control] });
const open = host => ({ role: 'Button', id: 'notes', labels: ['打开笔记 ' + host], enabled: true, clickable: true,
  editable: false, secret: false, bounds: { x: 10, y: 40, width: 160, height: 60 } });
const result = { ...open(''), id: 'done', role: 'TextView', labels: ['笔记列表'], clickable: false };

for (const platform of ['android', 'harmony', 'ios']) {
  test(platform + ' native demonstration keeps its target and checks on another host', async () => {
    const target = open(process.platform);
    const fixture = { schemaVersion: 1, platform, steps: [
      recordStep(page(target), { action: 'tap', id: target.id, role: target.role }, target),
      recordStep(page(result), { action: 'waitFor', label: result.labels[0] }, result),
      recordStep(page(result), { action: 'check', id: result.id }, result),
    ] };
    const json = JSON.stringify(fixture, null, 2).replaceAll('\n', EOL);
    if (output) {
      await mkdir(join(output, platform), { recursive: true });
      await writeFile(join(output, platform, 'recording.json'), json, { flag: 'wx' });
    }
    const document = JSON.parse(input ? await readFile(join(input, platform, 'recording.json'), 'utf8') : json);
    for (const recording of [document, { platform, steps: document.steps }]) {
      const plan = await prepareReplay(recording, platform);
      const expected = open(input ? producer : process.platform);
      const writes = [], receipts = [];
      const phone = {
        async snapshot() { return structuredClone(page(writes.length ? result : expected)); },
        async perform(step, view, node) { writes.push([step.kind, view.app, node.labels[0]]); },
      };
      await replayRecording(plan, phone, platform + ':mock', AbortSignal.timeout(3000),
        (index, action) => receipts.push([index, action]));
      assert.deepEqual(writes, [['tap', 'example.notes', expected.labels[0]]]);
      assert.deepEqual(receipts, [[1, 'tap'], [2, 'waitFor'], [3, 'check']]);
    }
  });
}
