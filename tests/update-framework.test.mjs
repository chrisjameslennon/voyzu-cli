import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './test-helpers.mjs';
import { updateFramework } from '../src/update-framework.ts';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const read = (root, file) => readFileSync(path.join(root, file), 'utf8');
const json = (root, file) => JSON.parse(read(root, file));
const exists = (root, file) => existsSync(path.join(root, file));
function write(root, file, content) {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
}

function fixtures(t) {
  const parent = temporaryDirectory(t);
  const root = path.join(parent, 'my-project'), source = path.join(parent, 'voyzu-applications');
  write(root, 'package.json', {
    name: 'customer', version: '3.0.0', private: true, workspaces: ['host', 'applications/*', 'extra/*'],
    dependencies: { next: '^15', custom: '^1', moved: '^1' },
    devDependencies: { tool: '^1' },
    scripts: { build: 'old build', custom: 'custom command' },
  });
  write(root, 'tsconfig.json', {
    compilerOptions: { strict: true, paths: { '@voyzu/runtime/composition': ['old.ts'], '@custom/*': ['./custom/*'] } },
  });
  write(root, 'host/package.json', { name: '@voyzu/project-host' });
  write(root, 'host/obsolete.ts', 'obsolete host file');
  write(root, 'host/public/my-logo.svg', 'custom logo');
  write(root, 'host/public/inactive/old.txt', 'inactive app assets');
  write(root, 'host/public/@example/active/icon.svg', 'old icon');
  write(root, 'host/.next/cache', 'stale build');
  write(root, 'libraries/runtime/obsolete.ts', 'obsolete runtime file');
  write(root, 'libraries/runtime/index.ts', 'old runtime');
  write(root, 'libraries/custom/index.ts', 'custom library');
  write(root, 'applications/active/application.ts', 'custom application');
  write(root, 'applications/active/package.json', { name: '@example/active' });
  write(root, 'voyzu.project.json', { authenticatingApplication: '@example/active', applications: [{ entry: './applications/active/application.ts' }], voyzu: { frameworkLibraries: ['runtime', 'custom'], future: true } });
  write(root, 'profiles/internal.json', 'saved profile');
  write(root, 'theme.css', 'custom theme');
  write(root, '.env', 'private config');
  write(root, 'app-data/active/data', 'persistent data');
  write(root, 'README.md', 'project readme');
  write(root, 'package-lock.json', 'existing lockfile');
  write(source, 'package.json', {
    name: 'template', version: '0.2.0', workspaces: ['host', 'applications/*'],
    dependencies: { next: '^16', newCore: '^2' },
    devDependencies: { moved: '^2', tool: '^2' },
    scripts: { build: 'new build', dev: 'dev command' },
  });
  write(source, 'tsconfig.json', { compilerOptions: { paths: { '@voyzu/runtime/composition': ['new.ts'], '@voyzu/components': ['components.ts'] } } });
  write(source, 'host/package.json', { name: '@voyzu/project-host', scripts: { build: 'next build' } });
  write(source, 'host/new.ts', 'new host');
  write(source, 'host/public/template-demo.svg', 'do not copy');
  write(source, 'libraries/runtime/index.ts', 'new runtime');
  write(source, 'libraries/components/index.ts', 'new library');
  write(source, 'libraries/custom/index.ts', 'do not copy');
  write(source, 'applications/active/application.ts', 'do not copy');
  write(source, 'theme.css', '@import "./libraries/style/src/tokens.css";');
  write(source, 'voyzu.project.json', { applications: [], authenticatingApplication: 'template-auth', voyzu: { frameworkLibraries: ['runtime', 'components'] } });
  write(source, 'profiles/internal.json', 'do not copy');
  write(source, 'package-lock.json', 'do not copy');
  const calls = [];
  const options = {
    repository: source,
    installDependencies: async (args, opts) => { calls.push(['npm', args, opts]); return ''; },
    loadRuntime: async (active, entry) => {
      assert.equal(active, root);
      if (entry === 'lifecycle/replace-assets') return { replaceApplicationAssets: async () => {
        calls.push(['assets']);
        write(root, 'host/public/@example/active/icon.svg', 'republished icon');
      } };
      assert.equal(entry, 'composition');
      return { compose: async () => { calls.push(['compose']); } };
    },
  };
  return { root, source, calls, options };
}

test('updates framework directories and requirements without replacing project-owned files', async t => {
  const { root, options, calls } = fixtures(t);
  const untouched = ['profiles/internal.json', 'theme.css', '.env', 'app-data/active/data',
    'applications/active/application.ts', 'applications/active/package.json', 'libraries/custom/index.ts',
    'host/public/my-logo.svg', 'host/public/inactive/old.txt', 'README.md', 'package-lock.json'];
  const before = Object.fromEntries(untouched.map(file => [file, read(root, file)]));
  const previousConfig = json(root, 'voyzu.project.json');
  const version = await updateFramework(root, options);
  assert.equal(version, '0.2.0');
  for (const file of untouched) assert.equal(read(root, file), before[file], file);
  for (const file of ['host/obsolete.ts', 'host/.next', 'libraries/runtime/obsolete.ts', 'host/public/template-demo.svg']) assert.equal(exists(root, file), false, file);
  assert.equal(read(root, 'host/new.ts'), 'new host');
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'new runtime');
  assert.equal(read(root, 'libraries/components/index.ts'), 'new library');
  assert.equal(read(root, 'host/public/@example/active/icon.svg'), 'republished icon');
  const manifest = json(root, 'package.json');
  assert.equal(manifest.name, 'customer');
  assert.equal(manifest.version, '0.2.0');
  assert.deepEqual(manifest.dependencies, { next: '^16', custom: '^1', newCore: '^2' });
  assert.deepEqual(manifest.devDependencies, { tool: '^2', moved: '^2' });
  assert.deepEqual(manifest.scripts, { build: 'new build', custom: 'custom command', dev: 'dev command' });
  assert.deepEqual(manifest.workspaces, ['host', 'applications/*', 'extra/*']);
  assert.equal(manifest.voyzu, undefined);
  assert.deepEqual(json(root, 'voyzu.project.json'), { ...previousConfig, voyzu: { frameworkLibraries: ['runtime', 'components'], future: true } });
  assert.deepEqual(json(root, 'tsconfig.json').compilerOptions, {
    strict: true, paths: { '@voyzu/runtime/composition': ['new.ts'], '@custom/*': ['./custom/*'], '@voyzu/components': ['components.ts'] },
  });
  assert.deepEqual(calls, [['npm', ['install', '--foreground-scripts'], { cwd: root }], ['assets'], ['compose']]);
  assert.equal(readdirSync(root).some(name => name.startsWith('.voyzu-update-')), false);
});

test('creates theme.css only when absent from an older project', async t => {
  const { root, source, options } = fixtures(t);
  rmSync(path.join(root, 'theme.css'));
  await updateFramework(root, options);
  assert.equal(read(root, 'theme.css'), read(source, 'theme.css'));
});

test('invalid template fails before changing framework files or installing dependencies', async t => {
  const { root, source, options, calls } = fixtures(t);
  rmSync(path.join(source, 'libraries/components'), { recursive: true });
  const manifest = read(root, 'package.json');
  await assert.rejects(updateFramework(root, options), /Required template library is missing/);
  assert.equal(read(root, 'package.json'), manifest);
  assert.equal(read(root, 'host/obsolete.ts'), 'obsolete host file');
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'old runtime');
  assert.deepEqual(calls, []);
});

test('npm failure prevents asset refresh and composition', async t => {
  const { root, options, calls } = fixtures(t);
  options.installDependencies = async () => { throw new Error('npm failed'); };
  await assert.rejects(updateFramework(root, options), /npm failed/);
  assert.deepEqual(calls, []);
  assert.equal(read(root, 'host/public/my-logo.svg'), 'custom logo');
});

test('CLI without Git warns and cancels before downloading in a noninteractive terminal', t => {
  const { root } = fixtures(t);
  const result = spawnSync(process.execPath, [cli, 'update-framework'], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /You do not appear to have any source control enabled/);
  assert.match(result.stdout, /Update cancelled/);
  assert.doesNotMatch(result.stdout, /Downloading/);
  assert.equal(read(root, 'host/obsolete.ts'), 'obsolete host file');
});

test('rejects legacy projects before replacing framework files', async t => {
  const { root, options, calls } = fixtures(t);
  const original = json(root, 'voyzu.project.json');
  delete original.voyzu;
  write(root, 'voyzu.project.json', original);
  const manifest = json(root, 'package.json');
  manifest.voyzu = { libraries: ['runtime'] };
  write(root, 'package.json', manifest);
  await assert.rejects(updateFramework(root, options), /voyzu.frameworkLibraries must be a non-empty array/);
  assert.deepEqual(json(root, 'voyzu.project.json'), original);
  assert.deepEqual(json(root, 'package.json'), manifest);
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'old runtime');
  assert.deepEqual(calls, []);
});

test('local-dir updates from the sibling voyzu-applications source rather than the remote repository', async t => {
  const { root, source, options, calls } = fixtures(t);
  write(source, 'libraries/runtime/index.ts', 'local framework changes');
  const version = await updateFramework(root, { ...options, repository: path.join(source, 'does-not-exist'), localDir: true });
  assert.equal(version, '0.2.0');
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'local framework changes');
  assert.equal(read(source, 'libraries/runtime/index.ts'), 'local framework changes');
  assert.deepEqual(calls, [['npm', ['install', '--foreground-scripts'], { cwd: root }], ['assets'], ['compose']]);
});

test('missing local framework directory fails before modifying the project', async t => {
  const { root, source, options, calls } = fixtures(t);
  rmSync(source, { recursive: true });
  await assert.rejects(updateFramework(root, { ...options, localDir: true }), /Expected a local directory: .*voyzu-applications/);
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'old runtime');
  assert.deepEqual(calls, []);
});

test('local framework update cannot use the project itself as its source', async t => {
  const { source, options, calls } = fixtures(t);
  await assert.rejects(updateFramework(source, { ...options, localDir: true }), /requires a separate voyzu-applications directory/);
  assert.deepEqual(calls, []);
});

test('CLI accepts local-dir for update-framework with an explicit project folder', t => {
  const { root, source } = fixtures(t);
  rmSync(source, { recursive: true });
  mkdirSync(path.join(root, '.git'));
  const result = spawnSync(process.execPath, [cli, 'update-framework', '--project', root, '--local-dir'], {
    cwd: path.dirname(root), encoding: 'utf8', timeout: 15000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected a local directory: .*voyzu-applications/);
  assert.equal(read(root, 'libraries/runtime/index.ts'), 'old runtime');
});
