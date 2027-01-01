import { cp, mkdir, readdir, readFile, writeFile, rename, lstat, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { runNpm } from './npm.ts';

// Only library names are fixed. Sources default to siblings of the calling project.
const libraries = ['simple-cdl-parser', 'cli'];
const localLog = (message: string) => console.log(process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' ? '\x1b[34m' + message + '\x1b[0m' : message);
export async function validateLocalLibraries(sourceRoot: string) {
  const missing = [];
  for (const library of libraries) {
    const directory = path.join(sourceRoot, `voyzu-${library}`);
    try {
      const manifest = await readJson(path.join(directory, 'package.json'));
      if (manifest.name !== `@voyzu/${library}`) throw new Error(`Expected @voyzu/${library} in ${directory}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing.push(directory);
      else throw error;
    }
  }
  if (missing.length) throw new Error(`--local-dir requires the Voyzu CLI and Simple CDL Parser source repositories beside the new project. Missing:\n${missing.join('\n')}`);
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
function within(root: string, target: string) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw new Error(`Invalid package path: ${target}`);
  return target;
}
async function copyPackages(root: string, packages: {name:string;directory:string}[]) {
  const modules = await realpath(path.join(root, 'node_modules'));
  const scope = within(modules, await realpath(path.join(modules, '@voyzu')));
  const copies = [];
  // Check every source and destination before removing installed files.
  for (const pkg of packages) {
    const destination = within(scope, path.join(scope, pkg.name.slice('@voyzu/'.length)));
    const stat = await lstat(destination);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Use install-local-deps first: ${destination} must be an installed directory.`);
    within(scope, await realpath(destination));
    const manifest = await readJson(path.join(pkg.directory, 'package.json'));
    if (!Array.isArray(manifest.files)) throw new Error(`${pkg.name} must declare its distributable files.`);
    const automatic = (await readdir(pkg.directory)).filter(name => /^(readme|licen[cs]e)(\..*)?$/i.test(name));
    const entries = [...new Set(['package.json', ...manifest.files, ...automatic])];
    const files = [];
    for (const entry of entries) {
      // Local Voyzu manifests use explicit paths, not npm pack's glob patterns.
      if (typeof entry !== 'string' || /[!*?\[\]{}]/.test(entry) || entry.split(/[\\/]/).includes('node_modules')) {
        throw new Error(`Unsupported distributable path in ${pkg.name}: ${entry}`);
      }
      const target = within(destination, path.resolve(destination, entry));
      const source = within(pkg.directory, await realpath(within(pkg.directory, path.resolve(pkg.directory, entry))));
      files.push({ source, target });
    }
    copies.push({ ...pkg, destination, files });
  }
  for (const pkg of copies) {
    // npm may have installed private dependencies here; preserve them.
    for (const entry of await readdir(pkg.destination)) {
      if (entry !== 'node_modules') await rm(within(pkg.destination, path.join(pkg.destination, entry)), { recursive: true, force: true });
    }
    for (const file of pkg.files) await cp(file.source, file.target, { recursive: true });
    localLog(`Copied ${pkg.name}`);
  }
}

/** @param {string} project @param {{ source?: string, install?: boolean, retainLocalLockfile?: boolean }} options */
export async function localDependencies(project: string, { source, install = false, retainLocalLockfile = false }: { source?: string; install?: boolean; retainLocalLockfile?: boolean } = {}) {
  const root = await realpath(project);
  localLog(`[voyzu] ${install ? 'Installing' : 'Copying'} local dependencies into ${root}`);
  const sourceRoot = path.resolve(source ?? path.dirname(root));
  const manifestPath = path.join(root, 'package.json');
  const original = await readFile(manifestPath, 'utf8');
  const host = JSON.parse(original);
  const packages = [];
  for (const library of libraries) {
    const name = `@voyzu/${library}`;
    const declared = host.dependencies?.[name] ?? host.devDependencies?.[name];
    if (!declared) continue;
    const directory = await realpath(path.join(sourceRoot, `voyzu-${library}`));
    const manifest = await readJson(path.join(directory, 'package.json'));
    if (manifest.name !== name) throw new Error(`Expected ${name} in ${directory}`);
    packages.push({ name, directory });
  }
  if (!packages.length) throw new Error('The calling project does not declare either standalone Voyzu package.');
  if (!install) {
    await copyPackages(root, packages);
    localLog(`Copied ${packages.length} local packages into ${root}`);
    return;
  }
  const archives = path.join(root, '.generated', 'packages');
  await mkdir(archives, { recursive: true });
  const packed = [];
  for (const pkg of packages) {
    localLog(`[voyzu] Packing ${pkg.name} from ${pkg.directory}`);
    const output = JSON.parse(await runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', archives], { cwd: pkg.directory, capture: true }));
    const result = Array.isArray(output) ? output[0] : output[pkg.name];
    const archive = within(archives, path.resolve(archives, result.filename));
    const hash = createHash('sha256').update(await readFile(archive)).digest('hex').slice(0, 16);
    const hashed = archive.replace(/\.tgz$/, `-${hash}.tgz`);
    await rename(archive, hashed);
    packed.push({ ...pkg, archive: hashed });
    localLog(`[voyzu] Packed ${pkg.name}: ${hashed}`);
  }
  const lockPath = path.join(root, 'package-lock.json');
  const originalLock = retainLocalLockfile ? null : await readFile(lockPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  try {
    // Install unpublished packages together so peer resolution uses these tarballs.
    await runNpm(['install', '--no-audit', '--no-fund', '--foreground-scripts', ...packed.map(pkg => pkg.archive)], { cwd: root });
  } finally {
    await writeFile(manifestPath, original);
    if (retainLocalLockfile) {
      // Project creation needs the local archives for subsequent npm installs.
      localLog('[voyzu] Restoring registry dependency declarations and updating lockfile');
      try {
        const lock = await readJson(lockPath);
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
          if (host[field]) lock.packages[''][field] = host[field];
          else delete lock.packages[''][field];
        }
        await writeFile(lockPath, json(lock));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } else {
      localLog('[voyzu] Restoring original dependency declarations and lockfile');
      if (originalLock === null) await rm(lockPath, { force: true });
      else await writeFile(lockPath, originalLock);
    }
  }
  localLog(`Installed ${packed.length} local libraries into ${root}`);
}
