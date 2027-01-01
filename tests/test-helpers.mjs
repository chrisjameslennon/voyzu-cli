import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

export function temporaryDirectory(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'voyzu-cli-test-'));
  t.after(() => {
    if (path.dirname(root) !== path.resolve(os.tmpdir())) throw new Error('Invalid test cleanup path');
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

export function isolatedNpmEnvironment(root) {
  const userconfig = path.join(root, 'user.npmrc');
  const globalconfig = path.join(root, 'global.npmrc');
  writeFileSync(userconfig, '');
  writeFileSync(globalconfig, '');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  return { ...env, npm_config_cache: path.join(root, 'npm-cache'), npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig, npm_config_offline: 'true', npm_config_update_notifier: 'false' };
}
