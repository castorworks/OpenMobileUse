import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { platforms, record, replay, replayLegacy } from '../test-support/portable-recording.mjs';

const [mode, directory, sourceHost] = process.argv.slice(2);
if (mode === 'record') {
  await mkdir(directory, { recursive: true });
  for (const platform of platforms) {
    const recording = await record(platform);
    await writeFile(join(directory, platform + '.json'), JSON.stringify(recording), 'utf8');
  }
  // Keep CI provenance outside the portable recording format.
  await writeFile(join(directory, 'host.txt'), process.platform, 'utf8');
} else if (mode === 'replay') {
  const host = await readFile(join(directory, 'host.txt'), 'utf8');
  if (sourceHost) assert.equal(host, sourceHost);
  for (const platform of platforms) {
    const data = JSON.parse(await readFile(join(directory, platform + '.json'), 'utf8'));
    await replay(data, platform);
    console.log(platform, host, '->', process.platform, 'OK');
  }
  await replayLegacy();
  console.log('schemaVersion 2 OK');
} else {
  throw Error('Expected record or replay and a recordings directory');
}
