import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { AndroidHierarchy } from '../../../dist/devices/android/visual.js';
import { AndroidAdapter, bridgeForeground } from '../../../dist/devices/android/adapter.js';
import { withObservationReporter, withObservationSignal } from '../../../dist/execution/observation.js';

async function fixture(t) {
  const app = 'example.feed';
  const view = { app, window: '.VisitorMainTabActivity', width: 320, height: 640, rotation: 0, controls: [] };
  const png = await sharp({ create: { width: 320, height: 640, channels: 3, background: 'white' } })
    .composite([{ left: 80, top: 210, input: { create: { width: 50, height: 50, channels: 3, background: 'red' } } }])
    .png().toBuffer();
  const state = { sources: 0, probes: 0, frames: 0, checks: 0, reports: [] };
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.endsWith('/source'));
    state.sources++;
    if (state.source) return Response.json({ value: state.source });
    clock += 20_000;
    state.onTimeout?.();
    throw new DOMException('Timed out', 'TimeoutError');
  });
  const adapter = {
    session: { id: 'fixture', url: 'http://127.0.0.1/session/fixture', screenshot: assert.fail },
    screen: { getLockState: async () => ({ power: 'awake', lock: 'unlocked' }) },
    async shell(args) {
      if (args[1] === 'input_method') return 'mInputShown=false';
      assert.equal(args[1], 'window');
      state.probes++;
      const title = 'Window{abc u0 ' + app + '/' + view.window + '}';
      return 'mCurrentFocus=' + title + '\nWindow #0 ' + title + ':\n  mAttrs={fl=' + (state.flags || 'HARDWARE_ACCELERATED') + '}';
    },
  };
  const hierarchy = new AndroidHierarchy(async (_, framed, slow) => {
    state.frames++;
    assert.ok(slow);
    assert.ok(framed.windowIdentity);
    state.onFrame?.();
    return png;
  });
  const read = (signal = AbortSignal.timeout(5000)) => withObservationReporter((_, name) => state.reports.push(name), () =>
    withObservationSignal(signal, () => hierarchy.read(adapter, async () => ({ ...view }), async (_, localIdentity) => {
      if (!state.source) assert.ok(localIdentity);
      state.checks++;
      if (state.stalled) throw new DOMException('Timed out', 'TimeoutError');
    })));
  return { read, state, view };
}

test('bridge verification checks the resumed activity, focused window, Android user, geometry and rotation', () => {
  const view = { app: 'example.app', window: '.Main', windowIdentity: 'Window{aa11 u0 example.app/example.app.Main}',
    width: 1080, height: 2310, rotation: 0 };
  const display = '  Display: mDisplayId=0\r\n  mCurrentFocus=' + view.windowIdentity + '\r\n  DisplayFrames w=1080 h=2310 r=0\r\n';
  const resumed = '   mResumedActivity: ActivityRecord{bcde u0 example.app/.Main t22}\r\n';
  assert.equal(bridgeForeground(display, resumed, view), view.app);
  for (const change of [display + display, display.replace('aa11', 'fb23'), display.replace('2310', '2230'),
    display.replace('r=0', 'r=1'), display.replace('DisplayId=0', 'DisplayId=1')])
    assert.throws(() => bridgeForeground(change, resumed, view));
  for (const change of ['', resumed + resumed, resumed.replace('u0', 'u1'), resumed.replace('Main', 'Other')])
    assert.throws(() => bridgeForeground(display, change, view));
});

test('a second capture rechecks both live Android reports and drops invalidated bridge geometry', async () => {
  const adapter = new AndroidAdapter({ mobile: assert.fail }, {}, assert.fail);
  const view = { app: 'example.app', window: '.Main', windowIdentity: 'Window{aa11 u0 example.app/example.app.Main}',
    width: 1080, height: 2310, rotation: 0, controls: [] };
  let width = 1080, reads = 0;
  adapter.shell = async args => {
    reads++;
    return args[1] === 'window'
      ? 'Display: mDisplayId=0\n mCurrentFocus=' + view.windowIdentity + '\n DisplayFrames w=' + width + ' h=2310 r=0\n'
      : 'mResumedActivity: ActivityRecord{bcde u0 example.app/.Main t22}';
  };
  assert.equal(await adapter.recheckBridgeWindow(), undefined);
  await adapter.checkBridgeForeground(view);
  assert.equal((await adapter.recheckBridgeWindow()).windowIdentity, view.windowIdentity);
  assert.equal(reads, 4);
  width = 700;
  await assert.rejects(adapter.recheckBridgeWindow(), /STALE_OBSERVATION/);
  assert.equal(adapter.usingBridge, false);
});

test('a stalled source reads a fresh bridge frame for the same activity with both window probes and a foreground check', async t => {
  const { read, state, view } = await fixture(t);
  for (let i = 0; i < 2; i++) assert.ok((await read()).visualFallback);
  assert.deepEqual([state.sources, state.frames, state.probes, state.checks], [1, 2, 4, 2]);
  assert.ok(state.reports.includes('ANDROID_SOURCE_TIMEOUT'));
  view.window = '.Next';
  state.source = '<node package="example.feed" class="Button" text="Next" bounds="[1,2][30,40]"/>';
  assert.equal((await read()).controls[0].labels[0], 'Next');
  assert.equal(state.sources, 2);
  assert.equal(state.frames, 2);
});

test('a local Android frame cannot override a secure screen or a stalled foreground check', async t => {
  const { read, state } = await fixture(t);
  state.flags = 'SECURE';
  await assert.rejects(read(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.equal(state.frames, 0);
  state.flags = '';
  state.onFrame = () => { state.flags = 'SECURE'; };
  await assert.rejects(read(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.equal(state.frames, 1);
  state.flags = '';
  state.onFrame = undefined;
  state.stalled = true;
  await assert.rejects(read(), /OBSERVATION_TIMEOUT/);
  assert.ok(state.reports.includes('ANDROID_VERIFY_TIMEOUT'));
});

test('cancelling during a slow source never starts another capture', async t => {
  const { read, state } = await fixture(t);
  const controller = new AbortController();
  state.onTimeout = () => controller.abort(Error('CANCELLED'));
  await assert.rejects(read(controller.signal), /CANCELLED/);
  assert.equal(state.frames, 0);
});
