import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { temporaryDirectory } from './test-helpers.mjs';
import { applicationCommand } from '../src/application-source.ts';
import { resolveApplication } from '../src/application-resolver.ts';

function application(root, folder, name) {
  const directory = path.join(root, 'applications', folder);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name }));
  writeFileSync(path.join(directory, 'application.ts'), `export default { name: '${name}', route: '/${folder}' };`);
}

function fixture(t, root = temporaryDirectory(t)) {
  mkdirSync(path.join(root, 'applications'), { recursive: true });
  writeFileSync(path.join(root, 'voyzu.project.json'), JSON.stringify({ applications: [] }));
  const lifecycle = path.join(root, 'libraries/runtime/src/lifecycle');
  mkdirSync(lifecycle, { recursive: true });
  writeFileSync(path.join(lifecycle, 'preflight.ts'), 'export function validateInstallation() {}');
  return root;
}

function installation() {
  const calls = [];
  return {
    calls,
    runNpm: async (...args) => { calls.push(['npm', ...args]); },
    loadRuntime: async () => ({ installApplications: async (root, options) => calls.push(['install', options.names]) }),
  };
}

for (const [name, folder] of [['@voyzu/catalog', 'voyzu-catalog'], ['catalog', 'catalog']]) {
  test(`create-app preserves ${name} and derives ${folder}`, async t => {
    const root = fixture(t);
    application(root, 'application-template', '@voyzu/application-template');
    const options = installation();
    await applicationCommand(root, 'create-app', [name], options);
    const target = path.join(root, 'applications', folder);
    assert.equal(JSON.parse(readFileSync(path.join(target, 'package.json'), 'utf8')).name, name);
    assert.match(readFileSync(path.join(target, 'application.ts'), 'utf8'), new RegExp(`/${folder}`));
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8')).applications,
      [{ entry: `./applications/${folder}/application.ts` }]);
    assert.deepEqual(options.calls.at(-1), ['install', [name]]);
  });
}

test('create-app rejects invalid names without copying or installing', async t => {
  const root = fixture(t);
  const options = installation();
  for (const name of ['', '@voyzu', '../catalog', '@voyzu/../catalog', 'Catalog', 'bad name', 'a'.repeat(215), 'node_modules']) {
    await assert.rejects(applicationCommand(root, 'create-app', [name], options), /Invalid application package name/);
  }
  assert.deepEqual(options.calls, []);
});

for (const [existingFolder, existingName] of [['different-folder', '@voyzu/catalog'], ['voyzu-catalog', '@other/item']]) {
  test(`create-app rejects collision with ${existingFolder} (${existingName})`, async t => {
    const root = fixture(t);
    application(root, 'application-template', '@voyzu/application-template');
    application(root, existingFolder, existingName);
    const options = installation();
    const before = readFileSync(path.join(root, 'voyzu.project.json'), 'utf8');
    await assert.rejects(applicationCommand(root, 'create-app', ['@voyzu/catalog'], options), /already (exists|present)/);
    assert.equal(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8'), before);
    assert.deepEqual(options.calls, []);
  });
}

test('resolver accepts exact identities and rejects ambiguity and unknown identifiers', async t => {
  const root = fixture(t);
  application(root, 'audit', '@voyzu/audit');
  assert.equal((await resolveApplication(root, 'audit')).name, '@voyzu/audit');
  assert.equal((await resolveApplication(root, '@voyzu/audit')).folder, 'audit');
  await assert.rejects(resolveApplication(root, 'audi'), /Unknown application identifier/);
  application(root, 'other', 'audit');
  await assert.rejects(resolveApplication(root, 'audit'), /Ambiguous application identifier/);
});

for (const command of ['fetch-app', 'add-app']) {
  for (const identifier of ['custom-folder', '@example/catalog']) {
    test(`${command} preserves source identity when selected by ${identifier}`, async t => {
      const source = fixture(t);
      const root = fixture(t);
      application(source, 'custom-folder', '@example/catalog');
      application(source, 'unrelated', '@example/unrelated');
      writeFileSync(path.join(source, 'applications/custom-folder/package.json'), JSON.stringify({
        name: '@example/catalog',
        voyzu: { dependencies: ['@example/unrelated'], libraries: ['shared'] },
      }));
      mkdirSync(path.join(source, 'libraries/shared'), { recursive: true });
      writeFileSync(path.join(source, 'libraries/shared/index.ts'), 'export const value = 1;');
      const options = installation();
      // Serve a real local Git repository over HTTP, matching the public CLI contract.
      const git = (...args) => execFileSync('git', args, { cwd: source, stdio: 'pipe' });
      git('init');
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Fixture');
      const server = createServer((req, res) => {
        // Smart HTTP uses git-upload-pack; the client requests a shallow clone.
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/info/refs' && url.searchParams.get('service') === 'git-upload-pack') {
          const refs = git('upload-pack', '--stateless-rpc', '--advertise-refs', '.');
          res.setHeader('Content-Type', 'application/x-git-upload-pack-advertisement');
          res.end(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), refs]));
        } else if (url.pathname === '/git-upload-pack' && req.method === 'POST') {
          const chunks = [];
          req.on('data', chunk => chunks.push(chunk));
          req.on('end', () => {
            try {
              const result = execFileSync('git', ['upload-pack', '--stateless-rpc', '.'], { cwd: source, input: Buffer.concat(chunks) });
              res.setHeader('Content-Type', 'application/x-git-upload-pack-result');
              res.end(result);
            } catch { res.writeHead(500).end(); }
          });
        } else res.writeHead(404).end();
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise(resolve => server.close(resolve)));
      await applicationCommand(root, command, [`http://127.0.0.1:${server.address().port}:${identifier}`], options);
      const target = path.join(root, 'applications', 'custom-folder');
      assert.equal(JSON.parse(readFileSync(path.join(target, 'package.json'), 'utf8')).name, '@example/catalog');
      assert.equal(existsSync(path.join(root, 'applications', 'example-catalog')), false);
      assert.equal(existsSync(path.join(root, 'applications', 'unrelated')), false);
      assert.equal(readFileSync(path.join(root, 'libraries/shared/index.ts'), 'utf8'), 'export const value = 1;');
      if (command === 'fetch-app') {
        assert.deepEqual(options.calls, []);
        assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8')).applications, []);
      } else {
        assert.deepEqual(options.calls.at(-1), ['install', ['@example/catalog']]);
        assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8')).applications,
          [{ entry: './applications/custom-folder/application.ts' }]);
      }
    });
  }
}

function localPair(t) {
  const parent = temporaryDirectory(t);
  const source = fixture(t, path.join(parent, 'voyzu-applications'));
  const root = fixture(t, path.join(parent, 'project'));
  application(source, 'widgets', '@voyzu/widgets');
  application(root, 'local-widgets', '@voyzu/widgets');
  const directory = path.join(root, 'applications/local-widgets');
  const sourceDirectory = path.join(source, 'applications/widgets');
  writeFileSync(path.join(directory, 'obsolete.ts'), 'old code');
  writeFileSync(path.join(sourceDirectory, 'new.ts'), 'new code');
  writeFileSync(path.join(sourceDirectory, 'package.json'), JSON.stringify({ name: '@voyzu/widgets', voyzu: { libraries: ['new-library', 'existing-library'] } }));
  for (const name of ['new-library', 'existing-library']) {
    mkdirSync(path.join(source, 'libraries', name), { recursive: true });
    writeFileSync(path.join(source, 'libraries', name, 'index.ts'), 'incoming');
  }
  mkdirSync(path.join(root, 'libraries/existing-library'), { recursive: true });
  writeFileSync(path.join(root, 'libraries/existing-library/index.ts'), 'local');
  const config = { applications: [{ entry: './applications/local-widgets/application.ts', name: '@voyzu/widgets' }] };
  writeFileSync(path.join(root, 'voyzu.project.json'), JSON.stringify(config));
  mkdirSync(path.join(root, 'app-data'));
  writeFileSync(path.join(root, 'app-data/persisted.json'), 'data');
  return { root, source, directory, sourceDirectory, config };
}

function updateOptions(calls) {
  return {
    localDir: true,
    confirmReinstall: async () => assert.fail('update-app must not prompt'),
    runNpm: async (args, { cwd }) => { calls.push(['npm', args, cwd]); },
    loadRuntime: async (root, entry) => {
      switch (entry) {
        case 'composition/data-model-directory': return { declaredDataModelsDirectory(app) {
          assert.equal(app.name, '@voyzu/widgets');
          assert.ok(existsSync(path.join(app.directory, 'new.ts')));
          return './models';
        } };
        case 'lifecycle/compile-models': return { async compileApplicationModel(root, app, definition) {
          calls.push(['compile', app.name, definition.dataModelsDirectory]);
        } };
        case 'lifecycle/replace-assets': return { async replaceApplicationAssets(root, name) { calls.push(['assets', name]); } };
        case 'composition': return { async compose() { calls.push(['compose']); } };
        default: assert.fail('Unexpected lifecycle entry: ' + entry);
      }
    },
  };
}

test('update-app replaces existing source, copies new libraries, compiles models, refreshes assets and composes without install processes', async t => {
  const { root, directory, config } = localPair(t);
  const calls = [];
  await applicationCommand(root, 'update-app', ['widgets'], updateOptions(calls));
  assert.equal(existsSync(path.join(directory, 'obsolete.ts')), false);
  assert.equal(readFileSync(path.join(directory, 'new.ts'), 'utf8'), 'new code');
  assert.equal(existsSync(path.join(root, 'applications/widgets')), false);
  assert.equal(readFileSync(path.join(root, 'libraries/new-library/index.ts'), 'utf8'), 'incoming');
  assert.equal(readFileSync(path.join(root, 'libraries/existing-library/index.ts'), 'utf8'), 'local');
  assert.equal(readFileSync(path.join(root, 'app-data/persisted.json'), 'utf8'), 'data');
  assert.equal(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8'), JSON.stringify(config));
  assert.deepEqual(calls, [
    ['npm', ['install', '--foreground-scripts'], root], ['compile', '@voyzu/widgets', './models'],
    ['assets', '@voyzu/widgets'], ['compose'],
  ]);
});

test('updating an omitted application preserves its enabled state and does not publish assets', async t => {
  const { root, config } = localPair(t);
  config.applications[0].omit = true;
  writeFileSync(path.join(root, 'voyzu.project.json'), JSON.stringify(config));
  const calls = [];
  await applicationCommand(root, 'update-app', ['local-widgets'], updateOptions(calls));
  assert.equal(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8'), JSON.stringify(config));
  assert.deepEqual(calls.map(call => call[0]), ['npm', 'compile', 'compose']);
});

test('add-app cancellation leaves source, libraries, registration and data untouched', async t => {
  const { root, directory, config } = localPair(t);
  const options = installation();
  let prompted;
  assert.equal(await applicationCommand(root, 'add-app', ['widgets'], {
    ...options, localDir: true, confirmReinstall: async name => { prompted = name; return false; },
  }), false);
  assert.equal(prompted, '@voyzu/widgets');
  assert.ok(existsSync(path.join(directory, 'obsolete.ts')));
  assert.equal(existsSync(path.join(root, 'libraries/new-library')), false);
  assert.equal(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8'), JSON.stringify(config));
  assert.deepEqual(options.calls, []);
});

test('add-app confirmation replaces source and runs installation processes', async t => {
  const { root, directory } = localPair(t);
  const options = installation();
  assert.equal(await applicationCommand(root, 'add-app', ['widgets'], {
    ...options, localDir: true, confirmReinstall: async name => name === '@voyzu/widgets',
  }), true);
  assert.equal(existsSync(path.join(directory, 'obsolete.ts')), false);
  assert.ok(existsSync(path.join(directory, 'new.ts')));
  assert.deepEqual(options.calls, [['npm', ['install', '--foreground-scripts'], { cwd: root }], ['install', ['@voyzu/widgets']]]);
});

test('add-app local-dir installs a new application without confirmation', async t => {
  const { root, source } = localPair(t);
  application(source, 'other', '@voyzu/other');
  const options = installation();
  await applicationCommand(root, 'add-app', ['other'], {
    ...options, localDir: true, confirmReinstall: async () => assert.fail('New application must not prompt'),
  });
  assert.ok(existsSync(path.join(root, 'applications/other/application.ts')));
  assert.deepEqual(options.calls.at(-1), ['install', ['@voyzu/other']]);
});

test('update-app rejects missing application and does not modify an unrelated local folder', async t => {
  const { root, source } = localPair(t);
  application(source, 'other', '@voyzu/other');
  application(root, 'other', '@local/other');
  const options = installation();
  await assert.rejects(applicationCommand(root, 'update-app', ['@voyzu/other'], { ...options, localDir: true }), /not present/);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'applications/other/package.json'), 'utf8')).name, '@local/other');
  assert.deepEqual(options.calls, []);
});

test('update-app rejects repository URLs with local-dir and cannot update from the project itself', async t => {
  const { root, source } = localPair(t);
  const options = installation();
  await assert.rejects(applicationCommand(root, 'update-app', ['https://example.com/repo:widgets'], { ...options, localDir: true }), /not a repository URL/);
  await assert.rejects(applicationCommand(source, 'update-app', ['widgets'], { ...options, localDir: true }), /separate voyzu-applications/);
});

test('CLI update-app local-dir runs npm, model compilation, assets and composition using existing runtime files', t => {
  const { root, directory } = localPair(t);
  const runtime = path.join(root, 'libraries/runtime');
  mkdirSync(path.join(runtime, 'src/composition'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-project', type: 'module' }));
  writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {
    '@voyzu/runtime/composition': ['./libraries/runtime/commands.ts'],
    '@voyzu/runtime/lifecycle/replace-assets': ['./libraries/runtime/commands.ts'],
  } } }));
  const npmCli = path.join(root, 'npm-cli.js');
  writeFileSync(npmCli, "import { appendFileSync } from 'node:fs'; appendFileSync('steps.txt', 'npm\\n');");
  writeFileSync(path.join(runtime, 'src/composition/data-model-directory.ts'),
    "export function declaredDataModelsDirectory() { return './models'; }");
  writeFileSync(path.join(runtime, 'src/lifecycle/compile-models.ts'),
    "import { appendFileSync } from 'node:fs'; export async function compileApplicationModel() { appendFileSync('steps.txt', 'compile\\n'); }");
  writeFileSync(path.join(runtime, 'commands.ts'), "import { appendFileSync } from 'node:fs'; export async function replaceApplicationAssets() { appendFileSync('steps.txt', 'assets\\n'); } export async function compose() { appendFileSync('steps.txt', 'compose\\n'); }");
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'update-app', 'widgets', '--local-dir'], {
    cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, npm_execpath: npmCli, NO_UPDATE_NOTIFIER: '1' },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Application updated/);
  assert.equal(readFileSync(path.join(root, 'steps.txt'), 'utf8'), 'npm\ncompile\nassets\ncompose\n');
  assert.ok(existsSync(path.join(directory, 'new.ts')));
});

test('a missing incoming library leaves the old application intact', async t => {
  const { root, directory, sourceDirectory } = localPair(t);
  writeFileSync(path.join(sourceDirectory, 'package.json'), JSON.stringify({ name: '@voyzu/widgets', voyzu: { libraries: ['missing-library'] } }));
  const calls = [];
  await assert.rejects(applicationCommand(root, 'update-app', ['widgets'], updateOptions(calls)), /Required template library is missing/);
  assert.ok(existsSync(path.join(directory, 'obsolete.ts')));
  assert.equal(existsSync(path.join(directory, 'new.ts')), false);
  assert.deepEqual(calls, []);
});
