import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { keepAwake } from '../../../dist/service/devices/keep-awake.js';

test('Android uses one cancellable shell pipe, unlinks the temporary DEX and sends no input events', async () => {
  const controller = new AbortController();
  const commands = [], replies = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
    kill() {
      this.killed = true;
      this.stdout.end();
      this.emit('close');
    },
  });
  child.stdin.on('data', data => {
    assert.deepEqual([...data], [1]);
    child.stdout.write('asleep\n');
  });
  const tools = {
    async run(_, args) { commands.push(args); },
    spawn(_, args, options) {
      assert.equal(options.windowsHide, true);
      commands.push(args);
      return child;
    },
  };
  await assert.rejects(keepAwake({ platform: 'android', id: 'usb' }, controller.signal, state => {
    replies.push(state);
    controller.abort();
  }, tools), { name: 'AbortError' });
  assert.deepEqual(replies, ['asleep']);
  assert.equal(child.killed, true);
  const path = commands[0].at(-1);
  assert.match(path, /^\/data\/local\/tmp\/omu-awake-[\da-f-]+\.dex$/);
  assert.deepEqual(commands, [
    ['-s', 'usb', 'push', commands[0][3], path],
    ['-s', 'usb', 'shell', 'chmod', '444', path],
    ['-s', 'usb', 'shell', '-T', 'CLASSPATH=' + path, 'app_process', '/', 'KeepAwake'],
    ['-s', 'usb', 'shell', 'rm', '-f', path],
  ]);
});

test('Harmony refreshes only a confirmed lit display and rejects reassigned network addresses', async () => {
  const target = { platform: 'harmony', id: 'host:port', connection: 'TCP', hardwareKey: 'serial' };
  for (const [serial, state, expected] of [
    ['serial', 'AWAKE', 'active'], ['serial', 'DIM', 'active'], ['serial', 'SLEEP', 'asleep'],
    ['serial', 'UNKNOWN', 'error'], ['serial', 'AWAKE\nCurrent State: SLEEP', 'error'],
    ['changed', 'AWAKE', 'conflict'],
  ]) {
    const controller = new AbortController();
    const commands = [], reports = [];
    const tools = {
      async run(_, args) {
        assert.deepEqual(args.slice(0, 3), ['-t', target.id, 'shell']);
        commands.push(args[3]);
        if (args[3] === 'param') return serial;
        if (args[3] === 'hidumper') return 'Current State: ' + state;
        assert.deepEqual(args.slice(3), ['power-shell', 'wakeup']);
        return 'WakeupDevice is called';
      },
    };
    const work = keepAwake(target, controller.signal, status => {
      reports.push(status);
      controller.abort();
    }, tools);
    if (expected === 'conflict') {
      await assert.rejects(work, /DEVICE_IDENTITY_CONFLICT/);
      assert.deepEqual(commands, ['param']);
    } else if (expected === 'error') await assert.rejects(work, /ANTI_IDLE_UNAVAILABLE/);
    else {
      await assert.rejects(work, { name: 'AbortError' });
      assert.deepEqual(reports, [expected]);
    }
    assert.equal(commands.includes('power-shell'), expected === 'active');
  }
});
