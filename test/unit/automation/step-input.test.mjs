import assert from 'node:assert/strict';
import test from 'node:test';
import { compileStep } from '../../../dist/execution/steps.js';
import { parseStep } from '../../../dist/cli/steps.js';

test('CLI flags and JSON compile to the same structured operation', async () => {
  const text = '--help=你好\nnext';
  const raw = { action: 'input', label: 'Search', text, replace: true };
  const cli = await parseStep(
    'input',
    ['--device', 'android:phone', '--label', 'Search', '--stdin', '--replace'],
    async () => text,
  );
  assert.deepEqual(await compileStep(raw, 'android'), {
    step: cli.step,
    observation: cli.observation,
  });
  assert.throws(() => compileStep({ action: 'tap', x: '0.5', y: 0.5 }, 'android'), {
    message: 'INVALID_STEP_ARGUMENT',
  });
  assert.throws(() => compileStep({ action: 'back' }, 'ios'), {
    message: 'BACK_REQUIRES_IOS_NAVIGATION_SELECTOR_ONLY',
  });
});

const point = { x: 0.5, y: 0.5 };
test('CLI validates gesture geometry and allowed editing commands', async () => {
  const args = ['--device', 'android:demo'];
  for (const kind of ['longPress', 'doubleTap', 'placeCursor']) {
    const { step } = await parseStep(kind, [...args, '--x', '0.5', '--y', '0.5']);
    assert.equal(step.kind, kind);
    assert.deepEqual(step.point, point);
  }
  const { step } = await parseStep('drag', [...args, '--from-x', '0', '--from-y', '0', '--to-x', '1', '--to-y', '1']);
  assert.equal(step.duration, 600);
  assert.deepEqual((await parseStep('editMenu', [...args, '--command-name', 'paste'])).step,
    { kind: 'editMenu', commandName: 'paste' });
  await assert.rejects(parseStep('editMenu', [...args, '--command-name', 'send']), /INVALID_STEP_ARGUMENT/);
  await assert.rejects(parseStep('drag', [...args, '--duration-ms', '40']), /OPTION_NOT_SUPPORTED_FOR_STEP/);
});
