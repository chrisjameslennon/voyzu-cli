import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { temporaryDirectory, isolatedNpmEnvironment } from './test-helpers.mjs';

const localDependencies = new URL('../src/local-dependencies.ts', import.meta.url).href;

for (const { install, existingLock, retainLocalLockfile, caption } of [
  { install: false, existingLock: true, caption: 'copy local contents and preserve nested dependencies without running build' },
  { install: true, existingLock: true, caption: 'install local packages and restore the existing lockfile' },
  { install: true, existingLock: false, caption: 'install local packages without creating a new lockfile' },
  { install: true, existingLock: false, retainLocalLockfile: true, caption: 'retain local archive references for project creation' },
]) {
  test(caption, t => {
    const root = temporaryDirectory(t);
    const project = path.join(root, 'project');
    const source = path.join(root, 'sources');
    const library = path.join(source, 'voyzu-simple-cdl-parser');
    const destination = path.join(project, 'node_modules', '@voyzu', 'simple-cdl-parser');
    mkdirSync(project, { recursive: true });
    mkdirSync(path.join(library, 'src'), { recursive: true });
    const manifest = JSON.stringify({ name: 'fixture-project', version: '1.0.0', dependencies: { '@voyzu/simple-cdl-parser': '0.2.0' } });
    writeFileSync(path.join(project, 'package.json'), manifest);
    const lockPath = path.join(project, 'package-lock.json');
    const originalLock = JSON.stringify({
      name: 'fixture-project', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': JSON.parse(manifest),
        'node_modules/@voyzu/simple-cdl-parser': {
          version: '0.2.0',
          resolved: 'https://registry.npmjs.org/@voyzu/simple-cdl-parser/-/simple-cdl-parser-0.2.0.tgz',
        },
      },
    }, null, 4) + '\r\n';
    if (existingLock) writeFileSync(lockPath, originalLock);
    writeFileSync(path.join(library, 'package.json'), JSON.stringify({
      name: '@voyzu/simple-cdl-parser', version: '0.2.0', files: ['src'],
      scripts: { assemble: `node -e "require('node:fs').writeFileSync('assemble-ran', 'yes')"`, build: `node -e "require('node:fs').writeFileSync('build-ran', 'yes')"` },
    }));
    const content = 'export const fixtureValue = 42;';
    writeFileSync(path.join(library, 'src', 'index.js'), content);
    writeFileSync(path.join(library, 'private-source.txt'), 'Not part of the package');
    if (!install) {
      mkdirSync(path.join(destination, 'node_modules', 'nested'), { recursive: true });
      writeFileSync(path.join(destination, 'package.json'), JSON.stringify({ name: '@voyzu/simple-cdl-parser', version: '0.2.0' }));
      writeFileSync(path.join(destination, 'obsolete.js'), 'old file');
      writeFileSync(path.join(destination, 'node_modules', 'nested', 'marker'), 'keep me');
    }
    // The child owns its npm environment; no process-wide changes affect other tests.
    const script = 'import { localDependencies } from ' + JSON.stringify(localDependencies) +
      '; await localDependencies(' + JSON.stringify(project) + ', ' + JSON.stringify({ source, install, retainLocalLockfile }) + ');';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: project, encoding: 'utf8', timeout: 60000, env: isolatedNpmEnvironment(root),
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(readFileSync(path.join(destination, 'src', 'index.js'), 'utf8'), content);
    assert.equal(JSON.parse(readFileSync(path.join(destination, 'package.json'), 'utf8')).name, '@voyzu/simple-cdl-parser');
    assert.equal(existsSync(path.join(destination, 'private-source.txt')), false);
    assert.equal(existsSync(path.join(library, 'build-ran')), false);
    assert.equal(existsSync(path.join(library, 'assemble-ran')), false);
    assert.equal(readFileSync(path.join(project, 'package.json'), 'utf8'), manifest);
    if (!install) {
      assert.equal(existsSync(path.join(destination, 'obsolete.js')), false);
      assert.equal(readFileSync(path.join(destination, 'node_modules', 'nested', 'marker'), 'utf8'), 'keep me');
    }
    if (retainLocalLockfile) {
      const lock = JSON.parse(readFileSync(path.join(project, 'package-lock.json'), 'utf8'));
      assert.equal(lock.packages[''].dependencies['@voyzu/simple-cdl-parser'], '0.2.0');
      assert.ok(lock.packages['node_modules/@voyzu/simple-cdl-parser']);
    } else if (existingLock) {
      assert.equal(readFileSync(lockPath, 'utf8'), originalLock);
    } else {
      assert.equal(existsSync(lockPath), false);
    }
  });
}
