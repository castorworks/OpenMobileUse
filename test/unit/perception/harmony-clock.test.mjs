import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { captureView } from '../../../dist/perception/capture.js';
import { harmonyView } from '../../../dist/perception/layout/native.js';
import { guardObservation, observationId } from '../../../dist/execution/steps.js';

const app = 'com.ohos.sceneboard';
const icon = 'AppIcon_Image_com.huawei.hmos.clockcom.huawei.hmos.clock.phoneentry0_undefined_0';
const face = '[40,20][216,196]';
const vertical = '[122,20][135,196]';
const horizontal = '[40,102][216,115]';
const image = await sharp({ create: { width: 256, height: 400, channels: 3, background: 'white' } }).png().toBuffer();

function frame(hand, { bundleName = app, id = icon, attributes = {}, target = 'Settings', box = face } = {}) {
  const node = (type, bounds, extra, ...children) => ({ attributes: { type, bounds, ...extra }, children });
  return harmonyView(node('Window', '[0,0][256,400]', { bundleName, focused: 'true' },
    node('Column', box, { id }, node('Stack', box, {},
      node('Image', hand, { clickable: 'false', ...attributes }))),
    node('Button', '[0,210][200,320]', { id: 'settings', text: target, clickable: 'true' })), 0);
}

const capture = (before, after) => captureView({
  snapshot: async () => after, screenshot: async () => image,
}, 'phone', before);

test('rotating SceneBoard clock hands allow capture without relaxing action or raw geometry checks', async () => {
  const before = frame(vertical);
  const after = frame(horizontal);
  const { metadata, view } = await capture(before, after);
  assert.equal(metadata.controlsChangedDuringCapture, false);
  assert.equal(view.controls[3].bounds.width, 176);
  assert.equal(before.controls[3].bounds.width, 13);
  assert.equal(metadata.observationId, observationId('phone', after));
  assert.notEqual(observationId('phone', before), metadata.observationId);
  const point = guardObservation('phone', before, { kind: 'tap', point: { x: 0.5, y: 0.1 } });
  assert.throws(() => point(after), /STALE_OBSERVATION/);
  const tap = guardObservation('phone', before, { kind: 'tap', selector: { id: 'settings' } });
  tap(after);
  assert.throws(() => tap(frame(horizontal, { target: 'Changed' })), /STALE_OBSERVATION/);
});

test('only centered passive clock imagery on the Harmony launcher can move', async () => {
  for (const options of [
    { bundleName: 'other.app' }, { id: 'AppIcon_Image_other' },
    { attributes: { clickable: 'true' } }, { attributes: { text: 'Alert' } },
    { attributes: { focused: 'true' } }, { attributes: { id: 'action' } },
  ]) {
    const result = await capture(frame(vertical, options), frame(horizontal, options));
    assert.equal(result.metadata.controlsChangedDuringCapture, true, JSON.stringify(options));
  }
  for (const after of [frame('[40,20][216,33]'), frame(horizontal, { target: 'Changed' }),
    frame(horizontal, { box: '[41,20][217,196]' }), frame(horizontal, { attributes: { clickable: 'true' } })]) {
    assert.equal((await capture(frame(vertical), after)).metadata.controlsChangedDuringCapture, true);
  }
});
