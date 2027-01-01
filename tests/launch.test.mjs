import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { temporaryDirectory } from './test-helpers.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

for (const linked of [false, true]) {
  test(`version flags work through ${linked ? 'a linked package' : 'the direct entry point'}`, t => {
    const root = temporaryDirectory(t);
    let entryRoot = packageRoot;
    if (linked) {
      entryRoot = path.join(root, 'linked-cli');
      // Directory junctions avoid requiring Windows file-symlink privileges.
      symlinkSync(packageRoot, entryRoot, process.platform === 'win32' ? 'junction' : 'dir');
    }
    for (const flag of ['-v', '--version']) {
      const result = spawnSync(process.execPath, [path.join(entryRoot, 'src', 'cli.mjs'), flag], {
        cwd: root, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      assert.equal(result.stdout.trim(), version);
    }
  });
}
