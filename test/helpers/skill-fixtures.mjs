import { fileURLToPath } from 'node:url';

export const skillFixtures = fileURLToPath(new URL('../fixtures/skills/', import.meta.url));
