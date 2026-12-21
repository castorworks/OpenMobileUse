import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { copyDesktopRuntime, copyServiceRuntime } from '../../desktop/build/copy-runtime.mjs';
import { projectRoot, distRoot, ocrData, apiSpec } from '../../dist/paths.js';

const entries = async root => (await readdir(root, { recursive: true })).map(file => file.replaceAll('\\', '/'));
async function staging(t) {
  const dir = await mkdtemp(join(tmpdir(), 'omu-package test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('dist contains one current JS module per source file, including nested directories', async () => {
  const src = await entries(join(projectRoot, 'src'));
  const expected = src.filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map(name => name.slice(0, -3) + '.js').sort();
  const actual = (await entries(distRoot)).filter(name => name.endsWith('.js')).sort();
  assert.deepEqual(actual, expected);
  assert.equal(JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8')).bin.omu, './dist/cli.js');
  for (const language of ['eng', 'chi_sim', 'chi_tra'])
    assert.ok((await readdir(ocrData)).includes(language + '.traineddata.gz'));
});

test('service build IDs include all sibling domains and stay fixed in a running process', async t => {
  const root = await staging(t);
  for (const relative of ['dist/paths.js', 'dist/service/version.js', 'docs/openapi.yaml']) {
    await mkdir(dirname(join(root, relative)), { recursive: true });
    await copyFile(join(projectRoot, relative), join(root, relative));
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '1.0.0' }));
  const reload = async revision => (await import(pathToFileURL(join(root, 'dist/service/version.js')).href + '?' + revision)).serviceVersion;
  const first = await reload(1);
  const id = first.buildId;
  await mkdir(join(root, 'dist/devices/android'), { recursive: true });
  await writeFile(join(root, 'dist/devices/android/screen.js'), 'export const version = 1;');
  const next = await reload(2);
  assert.equal(first.buildId, id);
  assert.notEqual(next.buildId, id);
  await writeFile(join(root, 'docs/openapi.yaml'), (await readFile(apiSpec, 'utf8')) + '\n');
  assert.notEqual((await reload(3)).buildId, next.buildId);
});

test('desktop service staging leaves out example skills, templates and locally exported samples', async t => {
  const input = await staging(t), output = await staging(t);
  for (const file of ['dist/cli.js', 'dist/skill-examples/example.zip', 'examples/scripts/settings-search.json',
    'examples/skills/omu.home@1.json', 'examples/skill-templates/demo.search@1.json']) {
    await mkdir(dirname(join(input, file)), { recursive: true });
    await writeFile(join(input, file), '');
  }
  await copyServiceRuntime(input, output);
  assert.deepEqual((await entries(output)).sort(), ['dist', 'dist/cli.js']);
});

test('desktop staging includes all runtime modules and styles without build tools or dependencies', async t => {
  const source = join(projectRoot, 'desktop');
  const output = await staging(t);
  await copyDesktopRuntime(source, output);
  const actual = new Set(await entries(output));
  for (const file of ['index.html', 'main.cjs', 'preload.cjs', 'assets/open-mobile-use.ico'])
    assert.ok(actual.has(file), file);
  for (const root of ['main', 'renderer', 'assets']) {
    for (const file of await entries(join(source, root)))
      assert.ok(actual.has(root + '/' + file), 'missing ' + file);
  }
  for (const name of ['build', 'node_modules', 'dist', 'electron.env', 'package-lock.json'])
    assert.ok(!actual.has(name), name);
  const html = await readFile(join(output, 'index.html'), 'utf8');
  for (const [, file] of html.matchAll(/(?:src|href)="(renderer\/[^"]+)"/g))
    assert.ok(actual.has(file), file);
});

test('runtime imports resolve with exact case, respect module boundaries and have no cycles', async () => {
  // Check emitted modules, so type-only imports cannot create false cycles.
  const graph = new Map();
  for (const root of ['dist', 'desktop/main', 'desktop/renderer']) {
    for (const file of await entries(join(projectRoot, root)))
      if (/\.[cm]?js$/.test(file)) graph.set(root + '/' + file, []);
  }
  for (const file of ['desktop/main.cjs', 'desktop/preload.cjs']) graph.set(file, []);
  for (const [file, deps] of graph) {
    const text = await readFile(join(projectRoot, file), 'utf8');
    const renderer = file.startsWith('desktop/renderer/');
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith('.')) {
        assert.ok(!renderer, file + ' imports ' + fileName);
        if (fileName.startsWith('@langchain/') || fileName === 'langchain')
          assert.ok(file.startsWith('dist/ai/models/') ||
            (file === 'dist/ai/conversation/graph.js' && fileName === '@langchain/langgraph'), file + ' imports ' + fileName);
        if (file.startsWith('dist/')) assert.notEqual(fileName, 'electron', file);
        continue;
      }
      const target = posix.join(posix.dirname(file), fileName);
      const edge = file + ' -> ' + target;
      assert.ok(graph.has(target), 'unresolved ' + edge);
      if (renderer) assert.ok(target.startsWith('desktop/renderer/'), edge);
      if (file.startsWith('dist/')) {
        assert.ok(target.startsWith('dist/'), edge);
        if (!file.startsWith('dist/cli/') && file !== 'dist/cli.js')
          assert.ok(!target.startsWith('dist/cli/'), edge);
        if (!/^dist\/(api|cli)\//.test(file)) assert.ok(!target.startsWith('dist/api/'), edge);
        if (/^dist\/(ai|automation|devices|execution|features|host|perception|shared|skills)\//.test(file))
          assert.ok(!/^dist\/(service|storage)\//.test(target), edge);
        if (/^dist\/(devices|execution|host|perception|shared|skills)\//.test(file))
          assert.ok(!/^dist\/(ai|automation)\//.test(target), edge);
        // The turn coordinator knows the tool protocol, never a provider,
        // a specific task, persistence or a concrete device.
        if (file.startsWith('dist/ai/loop/'))
          assert.ok(/^dist\/ai\/(loop|tools)\//.test(target), edge);
        if (/^dist\/(ai\/(agent|conversation)|automation\/tasks)\//.test(file))
          assert.ok(!target.startsWith('dist/ai/models/'), edge);
      }
      deps.push(target);
    }
  }
  const done = new Set();
  function visit(file, chain) {
    if (done.has(file)) return;
    assert.ok(!chain.includes(file), 'import cycle ' + [...chain, file].join(' -> '));
    for (const dep of graph.get(file)) visit(dep, [...chain, file]);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file, []);
});
