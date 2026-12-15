import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// This module and cli.js live at the root of dist in both npm and Electron.
// Resolve assets from the installation, independently of the working directory.
export const distRoot = dirname(fileURLToPath(import.meta.url));
export const projectRoot = dirname(distRoot);
export const apiSpec = join(projectRoot, 'docs', 'openapi.yaml');
export const bundledSkills = join(projectRoot, 'examples', 'skills');
export const bundledScripts = join(projectRoot, 'examples', 'scripts');
export const ocrData = join(distRoot, 'screen-text-data');
export const visionHelper = join(distRoot, 'recognize-text');
