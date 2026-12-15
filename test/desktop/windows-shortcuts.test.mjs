import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createWindowsShell } from '../../desktop/main/platform/windows-shell.cjs';
import { desktopRoot } from '../../desktop/main/paths.cjs';
import { projectRoot } from '../../dist/paths.js';

test('Windows taskbar and shortcuts retain the original Electron entry across source moves', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omu-shortcuts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = { isPackaged: false, getName: () => 'Open Mobile Use', getPath: name => join(dir, name) };
  const writes = [];
  const shell = {
    readShortcutLink: () => ({ target: process.execPath, args: '"' + join(desktopRoot, 'main.cjs') + '"' }),
    writeShortcutLink: (file, mode, details) => { writes.push({ file, mode, details }); return true; },
  };
  const integration = createWindowsShell(app, shell);
  assert.equal(desktopRoot, join(projectRoot, 'desktop'));
  const taskbar = integration.taskbarDetails();
  assert.equal(taskbar.relaunchCommand, '"' + process.execPath + '" "' + desktopRoot + '"');
  assert.ok((await stat(taskbar.appIconPath)).isFile());
  integration.updateShortcuts({ create: true });
  assert.equal(writes.length, 2);
  for (const { file, mode, details } of writes) {
    assert.equal(mode, 'create');
    assert.equal(details.cwd, desktopRoot);
    assert.equal(details.args, '"' + desktopRoot + '"');
    await writeFile(file, '');
  }
  writes.length = 0;
  integration.updateShortcuts();
  assert.deepEqual(writes.map(item => item.mode), ['update', 'update']);
  assert.ok(writes.every(({ details }) => !('args' in details)));
  writes.length = 0;
  shell.readShortcutLink = () => ({ target: process.execPath, args: '"' + dir + '"' });
  integration.updateShortcuts();
  assert.equal(writes.length, 0);
  app.isPackaged = true;
  assert.equal(integration.taskbarDetails().relaunchCommand, '"' + process.execPath + '"');
  shell.readShortcutLink = () => ({ target: join(dir, 'other.exe') });
  integration.updateShortcuts({ create: true });
  assert.equal(writes.length, 2);
  assert.ok(writes.every(({ details }) => details.cwd === dirname(process.execPath) && !details.args));
});
