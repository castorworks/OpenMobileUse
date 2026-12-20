import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { ZipArchive } from 'archiver';
import { buildManifest } from '../../desktop/renderer/scripts/studio.mjs';
import { exportSkillFile, importSkillFile } from '../../desktop/main/workbench/skill-files.mjs';
import { draftFromConversation, resolvePortableSkill, validatePortableSkill } from '../../dist/automation/workflows/portable.js';

const fields = { title: 'Find books', id: 'books.search', version: 2, platforms: ['android'],
  description: 'Find books on the search page', keywords: 'books，notes' };
const steps = [{ action: 'verifiedSearch', query: { param: 'term' }, firstResult: false }];

test('studio exports only referenced parameters, with no host, conversation or credential dependencies', async () => {
  const skill = buildManifest(fields, steps, {
    unused: { type: 'string', maxLength: 20 }, term: { type: 'string', maxLength: 6 },
  });
  assert.deepEqual(skill.parameters, { term: { type: 'string', maxLength: 6 } });
  assert.deepEqual(skill.keywords, ['books', 'notes']);
  for (const format of ['json', 'zip']) {
    const { filename, data } = await exportSkillFile(skill, format);
    assert.ok(filename.endsWith('.' + format));
    const imported = await importSkillFile(data);
    assert.deepEqual(imported, skill);
    const script = await resolvePortableSkill(imported, 'android', { term: '阅读' });
    assert.equal(script.steps[0].query, '阅读');
    await assert.rejects(resolvePortableSkill(imported, 'android', { term: 'too long' }), /INVALID_SKILL_ARGUMENTS/);
  }
  assert.throws(() => buildManifest(fields, []), /skillNeedSteps/);
  assert.throws(() => buildManifest(fields, [{ action: 'input', text: { param: '__proto__' } }]), /skillParamError/);
  assert.throws(() => buildManifest({ ...fields, id: '../bad' }, steps), /skillIdError/);
});

test('studio rejects raw scripts and V2 recordings in both JSON and ZIP files', async () => {
  const v2 = await readFile(new URL('../fixtures/legacy-recording-v2.json', import.meta.url));
  const flat = { platform: 'android', steps: [{ action: 'goHome' }] };
  for (const data of [v2, Buffer.from(JSON.stringify(flat)), Buffer.from(JSON.stringify({ steps: flat.steps })),
    Buffer.from('{bad json')]) {
    await assert.rejects(importSkillFile(data), /INVALID_FILE/);
    const zip = new ZipArchive();
    const bytes = buffer(zip);
    zip.append(data, { name: 'pkg/assets/skill.json' });
    await zip.finalize();
    await assert.rejects(importSkillFile(await bytes), /INVALID_FILE/);
  }
  await assert.rejects(draftFromConversation(JSON.parse(v2), 'Old'), /INVALID_SKILL/);
  await assert.rejects(draftFromConversation({ ...flat, targets: {} }, 'Old'), /INVALID_SKILL/);
  await assert.rejects(draftFromConversation({ steps: flat.steps }, 'No platform'), /INVALID_SKILL/);
  const skill = await draftFromConversation(flat, 'Home');
  assert.deepEqual(skill.platforms, ['android']);
  assert.deepEqual(skill.steps, flat.steps);
});

test('portable imports do not inherit installed skill privileges or run ZIP contents', async () => {
  const skill = buildManifest(fields, steps);
  for (const step of [{ skillId: 'omu.home', skillVersion: 1 }, { action: 'tap', id: { param: 'term' } },
    { action: 'input', text: { param: 'term' }, observation: 'stale' }]) {
    await assert.rejects(validatePortableSkill({ ...skill, steps: [...skill.steps, step] }), /INVALID_SKILL/);
  }
  const zip = new ZipArchive();
  const bytes = buffer(zip);
  zip.append('throw Error("not a manifest")', { name: 'pkg/scripts/run.mjs' });
  await zip.finalize();
  await assert.rejects(importSkillFile(await bytes), /INVALID_FILE/);
});

test('the portable runner protects bearer credentials and preserves the API path prefix', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omu-skill-runner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'assets'));
  await mkdir(join(directory, 'scripts'));
  await writeFile(join(directory, 'assets', 'skill.json'), JSON.stringify({ steps: [{ action: 'goHome' }] }));
  const runner = join(directory, 'scripts', 'run.mjs');
  await copyFile(new URL('../../desktop/main/workbench/skill-runner.mjs', import.meta.url), runner);

  const mock = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:9191/prefix/api/runs');
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(options.redirect, 'error');
      return Response.json({ id: 'run-1', status: 'succeeded' });
    };
  `;
  const exec = promisify(execFile);
  const run = base => exec(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock), runner], {
    env: { ...process.env, OMU_API_URL: base, OMU_API_TOKEN: 'fixture', OMU_DEVICE_ID: 'phone' },
    timeout: 8000,
    windowsHide: true,
  });
  for (const base of ['http://phone.example', 'https://user@phone.example', 'https://phone.example/?q=1',
    'https://phone.example/#part'])
    await assert.rejects(run(base), { stderr: /OMU_API_URL must be HTTPS or loopback HTTP/ });
  const { stdout } = await run('http://127.0.0.1:9191/prefix');
  assert.deepEqual(JSON.parse(stdout), { id: 'run-1', status: 'succeeded' });
});
