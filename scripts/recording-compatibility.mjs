import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { draftFromConversation, resolvePortableSkill } from '../dist/automation/workflows/portable.js';
import { exportSkillFile, importSkillFile } from '../desktop/main/workbench/skill-files.mjs';
import { platforms, record, replay, replayLegacy, manualSteps, replayManual } from '../test/helpers/portable-recording.mjs';
import { suggestions } from '../desktop/renderer/scripts/bindings.mjs';
import { buildManifest } from '../desktop/renderer/scripts/studio.mjs';

const [mode, directory, sourceHost] = process.argv.slice(2);
if (mode === 'record') {
  await mkdir(directory, { recursive: true });
  for (const platform of platforms) {
    const recording = await record(platform);
    await writeFile(join(directory, platform + '.json'), JSON.stringify(recording), 'utf8');
    const skill = await draftFromConversation(recording, 'Portable ' + platform);
    const steps = await manualSteps(platform);
    const [suggestion] = suggestions(steps);
    assert.equal(suggestion.count, 2);
    suggestion.apply();
    const manual = buildManifest({ id: 'reader', title: 'Reader', version: 1, keywords: '', platforms: [platform] }, steps);
    assert.doesNotMatch(JSON.stringify(manual), /Sample/);
    for (const format of ['json', 'zip']) {
      const file = await exportSkillFile(skill, format);
      await writeFile(join(directory, platform + '.skill.' + format), file.data);
      const edited = await exportSkillFile(manual, format);
      await writeFile(join(directory, platform + '.manual.' + format), edited.data);
    }
  }
  // Keep CI provenance outside the portable recording format.
  await writeFile(join(directory, 'host.txt'), process.platform, 'utf8');
} else if (mode === 'replay') {
  const host = await readFile(join(directory, 'host.txt'), 'utf8');
  if (sourceHost) assert.equal(host, sourceHost);
  for (const platform of platforms) {
    const data = JSON.parse(await readFile(join(directory, platform + '.json'), 'utf8'));
    await replay(data, platform);
    for (const format of ['json', 'zip']) {
      const file = platform + '.skill.' + format;
      const skill = await importSkillFile(await readFile(join(directory, file)));
      const script = await resolvePortableSkill(skill, platform);
      assert.deepEqual(script, data);
      await replay(script, platform);
      const manual = await importSkillFile(await readFile(join(directory, platform + '.manual.' + format)));
      await replayManual(await resolvePortableSkill(manual, platform, { query: '跨主机试读' }), platform);
    }
    console.log(platform, host, '->', process.platform, 'OK');
  }
  await replayLegacy();
  console.log('schemaVersion 2 OK');
} else {
  throw Error('Expected record or replay and a recordings directory');
}
