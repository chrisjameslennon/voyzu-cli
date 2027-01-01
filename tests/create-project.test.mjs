import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { temporaryDirectory } from './test-helpers.mjs';
import { createProject } from '../src/create-project.ts';

const auth = { entry: './applications/auth/application.ts' };
const catalog = { entry: './applications/catalog/application.ts' };
const omitted = { entry: './applications/omitted/application.ts', omit: true };
const settings = { frameworkLibraries: ['runtime'], future: true };
const base = { voyzu: settings, authenticatingApplication: '@example/auth', logo: '/brand/logo.svg', applications: [auth, catalog, omitted] };
function write(root, file, content) {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
}
function fixture(t, beforeUse = () => {}) {
  const source = temporaryDirectory(t), parent = temporaryDirectory(t);
  const destination = path.join(parent, 'new-project');
  for (const name of ['auth', 'catalog', 'omitted', 'shared']) {
    write(source, `applications/${name}/package.json`, {
      name: '@example/' + name,
      // A retired declaration must not expand the selected profile.
      ...(name === 'catalog' ? { voyzu: { dependencies: ['@example/shared', '@example/omitted'], libraries: ['docs', 'runtime'] } } : name === 'omitted' ? { voyzu: { libraries: ['omitted-lib'] } } : {}),
    });
    write(source, `applications/${name}/application.ts`, 'export default {};');
  }
  write(source, 'package.json', { name: 'source-project', type: 'module' });
  write(source, 'host/package.json', { name: '@voyzu/project-host' });
  write(source, 'libraries/runtime/src/lifecycle/preflight.ts', 'export function validateInstallation() {}');
  write(source, 'libraries/docs/index.ts', 'documentation');
  write(source, 'libraries/omitted-lib/index.ts', 'not selected');
  write(source, 'theme.css', 'custom theme');
  write(source, '.env', 'secret');
  write(source, 'voyzu.project.json', base);
  const calls = [];
  const options = {
    name: 'new-project',
    repositorySource: async (repository, use) => { calls.push(['repository', repository]); beforeUse(destination); return use(source); },
    installDependencies: async (args, settings) => { calls.push(['npm', args, settings.cwd]); return ''; },
    loadRuntime: async (root, entry) => {
      assert.equal(root, destination);
      assert.equal(entry, 'lifecycle/install');
      return { installApplications: async () => { calls.push(['install', root]); } };
    },
  };
  async function create(specification) {
    const previous = process.cwd();
    process.chdir(parent);
    try { await createProject(specification, options); }
    finally { process.chdir(previous); }
  }
  const configuration = () => JSON.parse(readFileSync(path.join(destination, 'voyzu.project.json'), 'utf8'));
  return { source, destination, calls, create, configuration };
}

test('creates a project from root configuration when no profiles are present', async t => {
  const { destination, calls, create, configuration } = fixture(t);
  await create('https://git.example.com:8443/team/project');
  assert.deepEqual(calls, [['repository', 'https://git.example.com:8443/team/project'], ['npm', ['install', '--foreground-scripts'], destination], ['install', destination]]);
  assert.deepEqual(configuration(), { ...base, applications: [auth, catalog] });
  assert.equal(readFileSync(path.join(destination, 'theme.css'), 'utf8'), 'custom theme');
  assert.equal(existsSync(path.join(destination, 'profiles')), false);
  assert.equal(existsSync(path.join(destination, 'applications/omitted')), false);
  assert.equal(existsSync(path.join(destination, 'applications/shared')), false);
  assert.equal(existsSync(path.join(destination, 'libraries/runtime')), true);
  assert.equal(existsSync(path.join(destination, 'libraries/docs')), true);
  assert.equal(existsSync(path.join(destination, 'libraries/omitted-lib')), false);
  assert.equal(JSON.parse(readFileSync(path.join(destination, 'package.json'), 'utf8')).voyzu, undefined);
  assert.equal(existsSync(path.join(destination, '.env')), false);
});

test('creates a project in an existing empty folder', async t => {
  const { destination, create, configuration } = fixture(t);
  mkdirSync(destination);
  await create('https://git.example.com/team/project');
  assert.equal(configuration().logo, base.logo);
});

test('preserves existing Git metadata during project creation', async t => {
  const { destination, create, configuration } = fixture(t);
  write(destination, '.git/config', '[core]\n    repositoryformatversion = 0\n');
  write(destination, '.git/HEAD', 'ref: refs/heads/main\n');
  await create('https://git.example.com/team/project');
  assert.equal(configuration().logo, base.logo);
  assert.equal(readFileSync(path.join(destination, '.git/config'), 'utf8'), '[core]\n    repositoryformatversion = 0\n');
  assert.equal(readFileSync(path.join(destination, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main\n');
});

test('preserves a Git worktree pointer during project creation', async t => {
  const { destination, create } = fixture(t);
  write(destination, '.git', 'gitdir: ../other/.git/worktrees/new-project\n');
  await create('https://git.example.com/team/project');
  assert.equal(readFileSync(path.join(destination, '.git'), 'utf8'), 'gitdir: ../other/.git/worktrees/new-project\n');
});

test('rejects non-empty targets before fetching the template', async t => {
  const { destination, calls, create } = fixture(t);
  write(destination, '.git/HEAD', 'ref: refs/heads/main');
  write(destination, 'README.md', 'existing content');
  await assert.rejects(create('https://git.example.com/team/project'), /Target folder is not empty:/);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(path.join(destination, 'README.md'), 'utf8'), 'existing content');
  assert.equal(existsSync(path.join(destination, 'package.json')), false);
});

test('rejects a non-directory target', async t => {
  const { destination, calls, create } = fixture(t);
  writeFileSync(destination, 'existing file');
  await assert.rejects(create('https://git.example.com/team/project'), /Target folder is not a directory:/);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(destination, 'utf8'), 'existing file');
});

test('rechecks the target after fetching the template', async t => {
  const { destination, create } = fixture(t, target => write(target, 'theme.css', 'new user content'));
  await assert.rejects(create('https://git.example.com/team/project'), /Target folder is not empty:/);
  assert.equal(readFileSync(path.join(destination, 'theme.css'), 'utf8'), 'new user content');
  assert.equal(existsSync(path.join(destination, 'package.json')), false);
});

test('empty profiles directory does not require a profile', async t => {
  const { source, create, configuration } = fixture(t);
  mkdirSync(path.join(source, 'profiles'));
  write(source, 'profiles/README.md', 'not a profile');
  await create('https://git.example.com/team/project');
  assert.equal(configuration().logo, base.logo);
});

test('source profiles require an explicit profile even when the root configuration exists', async t => {
  const { source, destination, create, calls } = fixture(t);
  write(source, 'profiles/production.json', { authenticatingApplication: '@example/auth', applications: [auth] });
  await assert.rejects(create('https://git.example.com/team/project'), /The source repository contains project profiles\. You must specify a profile name when creating a project from this repository\./);
  assert.equal(existsSync(destination), false);
  assert.deepEqual(calls, [['repository', 'https://git.example.com/team/project']]);
});

test('explicit profile selects profile instead of root configuration, also with an explicit port', async t => {
  const { source, destination, create, configuration, calls } = fixture(t);
  write(source, 'profiles/production.json', { authenticatingApplication: '@example/auth', applications: [auth], logo: '/production.svg' });
  await create('http://git.example.com:8080/team/project:production');
  assert.deepEqual(calls[0], ['repository', 'http://git.example.com:8080/team/project']);
  assert.deepEqual(configuration(), { authenticatingApplication: '@example/auth', applications: [auth], logo: '/production.svg', voyzu: settings, composedFromProfile: 'profiles/production.json' });
  assert.equal(existsSync(path.join(destination, 'profiles')), false);
  assert.equal(existsSync(path.join(destination, 'applications/catalog')), false);
  assert.equal(existsSync(path.join(destination, 'libraries/runtime')), true);
  assert.equal(existsSync(path.join(destination, 'libraries/docs')), false);
});

test('default repository profile shorthand remains supported', async t => {
  const { source, create, configuration, calls } = fixture(t);
  write(source, 'profiles/get-started.json', { authenticatingApplication: '@example/auth', applications: [auth] });
  await create('get-started');
  assert.deepEqual(calls[0], ['repository', 'https://github.com/chrisjameslennon/voyzu-applications']);
  assert.equal(configuration().composedFromProfile, 'profiles/get-started.json');
});

test('missing root configuration and missing explicitly requested profile fail before creation', async t => {
  const { source, destination, create } = fixture(t);
  rmSync(path.join(source, 'voyzu.project.json'));
  await assert.rejects(create('https://git.example.com/team/project'), /does not contain voyzu.project.json/);
  await assert.rejects(create('https://git.example.com/team/project:missing'), /Template profile not found: profiles\/missing.json/);
  assert.equal(existsSync(destination), false);
});

test('profile creation rejects missing root settings or profile-level framework declarations', async t => {
  const { source, destination, create } = fixture(t);
  const profile = { authenticatingApplication: '@example/auth', applications: [auth] };
  write(source, 'profiles/production.json', { ...profile, voyzu: { frameworkLibraries: ['docs'] } });
  await assert.rejects(create('https://git.example.com/team/project:production'), /profiles must not declare voyzu settings/);
  write(source, 'profiles/production.json', profile);
  write(source, 'voyzu.project.json', { ...base, voyzu: { frameworkLibraries: [] } });
  await assert.rejects(create('https://git.example.com/team/project:production'), /voyzu.frameworkLibraries must be a non-empty array/);
  rmSync(path.join(source, 'voyzu.project.json'));
  await assert.rejects(create('https://git.example.com/team/project:production'), /must contain a regular voyzu.project.json/);
  assert.equal(existsSync(destination), false);
});

test('local-dir creation requires the standalone source directories before fetching the template', async t => {
  const parent = temporaryDirectory(t);
  const previous = process.cwd();
  process.chdir(parent);
  try {
    await assert.rejects(createProject('get-started', {
      name: 'new-project', localDir: true,
      repositorySource: async () => { throw new Error('Should not fetch the template'); },
      loadRuntime: async () => { throw new Error('Should not load runtime'); },
    }), /--local-dir requires the Voyzu CLI and Simple CDL Parser/);
    assert.equal(existsSync(path.join(parent, 'new-project')), false);
  } finally { process.chdir(previous); }
});
