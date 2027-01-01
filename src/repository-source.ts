import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { tmpdir } from 'node:os';

import { timedOperation } from './presentation.ts';

const exec = promisify(execFile);

export async function withRepositorySource<T>(repository: string, use: (source: string) => T | Promise<T>) {
  if (repository.startsWith('@')) {
    if (!/^@[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw new Error('Use @owner/repository or an HTTPS repository URL.');
    repository = 'https://github.com/' + repository.slice(1);
  }
  if (!/^https?:\/\//i.test(repository)) {
    // Explicit local repositories support development before templates are published.
    return use(await realpath(repository));
  }
  const url = new URL(repository);
  if (url.username || url.password || url.search || url.hash) throw new Error('Repository URLs must not contain credentials, queries or fragments.');
  const temporary = await mkdtemp(path.join(tmpdir(), 'voyzu-application-'));
  try {
    const source = path.join(temporary, 'source');
    await timedOperation(`Downloading ${repository}`, () => exec('git', ['clone', '--depth', '1', '--', repository, source], { windowsHide: true }));
    return await use(source);
  } finally {
    if (path.dirname(temporary) !== path.resolve(tmpdir()) || !path.basename(temporary).startsWith('voyzu-application-')) throw new Error('Invalid application cleanup directory');
    await rm(temporary, { recursive: true, force: true });
  }
}

