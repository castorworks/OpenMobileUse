import test from 'node:test';
import { platforms, record, replay, replayLegacy } from '../test-support/portable-recording.mjs';

for (const platform of platforms) {
  test(platform + ' conversation recording round-trips as portable JSON', async () => {
    const data = JSON.stringify(await record(platform));
    await replay(JSON.parse(data), platform);
  });
}

test('a version 2 recording replays with its original labels and guards', replayLegacy);
