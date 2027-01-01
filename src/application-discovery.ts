import { readdir, readFile, lstat } from 'node:fs/promises';
import path from 'node:path';

/** Discover direct application folders and validate canonical package identities. */
export async function discoverApplications(root: string) {
  const applications = [];
  const names = new Set();
  for (const item of await readdir(path.join(root, 'applications'), { withFileTypes: true })) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    const directory = path.join(root, 'applications', item.name);
    let manifest;
    try { manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (typeof manifest.name !== 'string' || !manifest.name) throw new Error(`Application ${item.name} has no package name.`);
    if (names.has(manifest.name)) throw new Error(`Duplicate application package name: ${manifest.name}.`);
    names.add(manifest.name);
    applications.push({ name: manifest.name, folder: item.name, directory, manifest });
  }
  return applications;
}

/** Find the conventional entry without importing application code. */
export async function applicationEntry(root: string, folder: string) {
  const directory = path.join(root, 'applications', folder);
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('Application folders must not be symlinks.');
  for (const extension of ['ts', 'mjs', 'js']) {
    const entry = `./applications/${folder}/application.${extension}`;
    try {
      const stat = await lstat(path.join(root, entry));
      if (stat.isSymbolicLink()) throw new Error(`Application entries must not be symlinks: ${entry}`);
      if (stat.isFile()) return entry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`No application entry found in ${directory}`);
}
