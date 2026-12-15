import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { visionHelper } from '../../dist/paths.js';

if (process.platform === 'darwin') {
  execFileSync(
    'xcrun',
    [
      'clang',
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-framework',
      'Vision',
      '-framework',
      'CoreGraphics',
      fileURLToPath(new URL('./recognize-text.m', import.meta.url)),
      '-o',
      visionHelper,
    ],
    { stdio: 'inherit' },
  );
}
