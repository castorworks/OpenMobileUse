const { existsSync, mkdirSync } = require('node:fs');
const { basename, dirname, isAbsolute, join, resolve } = require('node:path');

const { desktopRoot } = require('../paths.cjs');
const appId = 'com.castorworks.openmobileuse';
const icon = join(desktopRoot, 'assets', 'open-mobile-use.ico');

function createWindowsShell(app, shell) {
  const inSource = () => process.defaultApp || !app.isPackaged;

  function taskbarDetails() {
    const relaunchCommand = inSource() ? `"${process.execPath}" "${desktopRoot}"` : `"${process.execPath}"`;
    return {
      appId,
      appIconPath: icon,
      appIconIndex: 0,
      relaunchCommand,
      relaunchDisplayName: app.getName(),
    };
  }

  function samePath(value, expected) {
    return isAbsolute(value || '') && resolve(value).toLowerCase() === resolve(expected).toLowerCase();
  }

  function launchesThisWorkbench(shortcut) {
    if (samePath(shortcut.target, process.execPath)) {
      if (!inSource()) return true;
      const match = /^\s*(?:"([^"]+)"|(\S+))/.exec(shortcut.args || '');
      const entry = match?.[1] || match?.[2];
      if (entry && (isAbsolute(entry) || shortcut.cwd)) {
        const target = isAbsolute(entry) ? entry : resolve(shortcut.cwd, entry);
        return samePath(target, desktopRoot) || samePath(target, join(desktopRoot, 'main.cjs'));
      }
    }
    return /^(?:cmd|powershell|pwsh|npm)\.exe$/i.test(basename(shortcut.target || '')) &&
      samePath(shortcut.cwd, dirname(desktopRoot)) &&
      /\bnpm(?:\.cmd)?\s+run\s+desktop(?=\s|["&]|$)/i.test(shortcut.args || '');
  }

  function updateShortcuts({ create = false } = {}) {
    const name = `${app.getName()}.lnk`;
    const directories = [
      app.getPath('desktop'),
      join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    ];
    const appearance = { icon, iconIndex: 0, appUserModelId: appId };
    for (const directory of directories) {
      const link = join(directory, name);
      try {
        const existing = existsSync(link) ? shell.readShortcutLink(link) : undefined;
        const belongsHere = existing && launchesThisWorkbench(existing);
        if (!create && !belongsHere) continue;
        if (belongsHere) {
          if (samePath(existing.icon, icon) && existing.iconIndex === 0 && existing.appUserModelId === appId) continue;
          if (!shell.writeShortcutLink(link, 'update', appearance)) throw Error(`Could not update ${link}`);
          continue;
        }
        mkdirSync(directory, { recursive: true });
        const source = inSource();
        const details = {
          ...appearance,
          target: process.execPath,
          args: source ? `"${desktopRoot}"` : '',
          cwd: source ? desktopRoot : dirname(process.execPath),
          description: app.getName(),
        };
        if (!shell.writeShortcutLink(link, existing ? 'update' : 'create', details)) throw Error(`Could not write ${link}`);
      } catch (error) {
        if (create) throw error;
        console.warn(`Could not refresh the Open Mobile Use shortcut at ${link}: ${error.message}`);
      }
    }
  }

  return { appId, taskbarDetails, updateShortcuts };
}

module.exports = { createWindowsShell };
