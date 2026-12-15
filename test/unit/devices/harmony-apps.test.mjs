import assert from 'node:assert/strict';
import test from 'node:test';
import { Harmony } from '../../../dist/devices/harmony/driver.js';

function device(...responses) {
  const phone = new Harmony('offline', () => assert.fail('Discovery must not dispatch an action'));
  const commands = [];
  phone.shell = async (...args) => {
    commands.push(args);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  };
  return { phone, commands };
}

test('Harmony obtains localized app labels and valid bundle names in one call', async () => {
  const { phone, commands } = device(JSON.stringify([
    { bundleName: 'example.reader', label: '阅读' },
    { bundleName: 'example.notes', label: ' ' },
    { bundleName: 'example.other', label: '阅读' },
    { bundleName: 'example.notes;bad' }, null,
  ]));
  assert.deepEqual(await phone.listApps(), [
    { id: 'example.reader', name: '阅读' }, { id: 'example.notes' }, { id: 'example.other', name: '阅读' },
  ]);
  assert.deepEqual(commands, [['bm', 'dump', '-a', '-l']]);
});

test('Harmony falls back to the grouped bundle list on older devices', async () => {
  const list = 'ID: 100:\r\n\texample.reader\r\n\texample.other\r\nID: 0:\r\n\texample.reader\r\n';
  for (const response of [Error('unsupported flag'), 'warning: labels unavailable', '[{', list]) {
    const { phone, commands } = device(response, list);
    assert.deepEqual(await phone.listApps(), [{ id: 'example.reader' }, { id: 'example.other' }]);
    assert.equal(commands.length, response === list ? 1 : 2);
    if (response !== list) assert.deepEqual(commands[1], ['bm', 'dump', '-a']);
  }
});

test('Harmony distinguishes missing inventory from an absent app and avoids retrying timeouts', async () => {
  const unavailable = device('[]', 'error: failed to get information');
  await assert.rejects(unavailable.phone.listApps(), /APP_LIST_UNAVAILABLE/);
  const timeout = device(Object.assign(Error('timeout'), { killed: true }));
  await assert.rejects(timeout.phone.listApps(), /timeout/);
  assert.equal(timeout.commands.length, 1);
});
