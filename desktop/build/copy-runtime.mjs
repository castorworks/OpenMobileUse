import { existsSync } from 'node:fs';
import { cp, copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function copyIconLensRuntime(project, destination) {
  for (const folder of ['runtime', 'vendor']) {
    const relative = join(folder, 'iconlens');
    await cp(join(project, relative), join(destination, relative), { recursive: true, verbatimSymlinks: true });
  }
}

export async function copyServiceRuntime(project, destination) {
  const ffmpeg = join('runtime', 'ffmpeg', process.platform + '-' + process.arch);
  if (existsSync(join(project, ffmpeg, 'version')))
    await cp(join(project, ffmpeg), join(destination, ffmpeg), { recursive: true });
  const dist = join(project, 'dist');
  // Older builds may have left exported files alongside the runtime.
  await cp(dist, join(destination, 'dist'), {
    recursive: true, filter: source => source !== join(dist, 'skill-examples'),
  });
  const ocr = join('runtime', 'rapidocr');
  if (existsSync(join(project, ocr, 'version'))) {
    await cp(join(project, ocr), join(destination, ocr), { recursive: true, verbatimSymlinks: true });
  }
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
