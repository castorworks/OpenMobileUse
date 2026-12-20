import { cp, copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function copyServiceRuntime(project, destination) {
  const dist = join(project, 'dist');
  await cp(dist, join(destination, 'dist'), {
    recursive: true, filter: source => source !== join(dist, 'skill-examples'),
  });
  // Only the legacy scripts are runtime assets. Keep example skills out of the app.
  const scripts = join('examples', 'scripts');
  await cp(join(project, scripts), join(destination, scripts), { recursive: true });
}

// Package the same entrypoints and module directories that the workbench
// uses in development. Exclude build inputs, staging trees and dependencies.
export async function copyDesktopRuntime(source, destination, root = true) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const name = entry.name;
    const from = join(source, name);
    const to = join(destination, name);
    if (entry.isDirectory()) {
      if (root && !['main', 'renderer', 'assets'].includes(name)) continue;
      if (['node_modules', 'dist', 'build'].includes(name)) continue;
      await copyDesktopRuntime(from, to, false);
    } else if (entry.isFile() && (root ? ['main.cjs', 'preload.cjs', 'index.html'].includes(name)
        : /\.(?:cjs|mjs|js|html|css|ico|svg|png)$/.test(name))) {
      await copyFile(from, to);
    }
  }
}
