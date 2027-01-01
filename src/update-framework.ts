import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_REPOSITORY } from './repository-reference.ts';
import { withRepositorySource } from './repository-source.ts';
import { copySource, selectLibraries, frameworkSettings } from './template-source.ts';
import { runNpm } from './npm.ts';
import { operation } from './presentation.ts';

type Strings = Record<string, string>;
type WorkspaceConfig = string[] | { packages: string[]; [key: string]: unknown };
type Manifest = {
  name?: string;
  version?: string;
  dependencies?: Strings;
  devDependencies?: Strings;
  optionalDependencies?: Strings;
  scripts?: Strings;
  engines?: Strings;
  workspaces?: WorkspaceConfig;
  [key: string]: unknown;
};
type TsConfig = {
  compilerOptions?: { paths?: Record<string, string[]>; [key: string]: unknown };
  [key: string]: unknown;
};
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2) + '\n');
const stat = async (file: string) => lstat(file).catch(error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});
const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];

function mergeManifest(local: Manifest, incoming: Manifest): Manifest {
  const merged = { ...local, version: incoming.version };
  // Incoming framework requirements take precedence, including when a package
  // moves between dependency groups. Unknown local entries are developer-owned.
  for (const field of dependencyFields) {
    if (local[field] || incoming[field]) merged[field] = { ...local[field] };
  }
  for (const field of dependencyFields) {
    for (const [name, range] of Object.entries(incoming[field] ?? {})) {
      for (const other of dependencyFields) if (other !== field && merged[other]) delete merged[other][name];
      (merged[field] ??= {})[name] = range;
    }
  }
  merged.scripts = { ...local.scripts, ...incoming.scripts };
  merged.engines = { ...local.engines, ...incoming.engines };
  const workspaceNames = (config?: WorkspaceConfig) => Array.isArray(config) ? config : config?.packages ?? [];
  const packages = union(workspaceNames(local.workspaces), workspaceNames(incoming.workspaces));
  merged.workspaces = local.workspaces && !Array.isArray(local.workspaces) ? { ...local.workspaces, packages } : packages;
  return merged;
}

function mergeTsConfig(local: TsConfig, incoming: TsConfig): TsConfig {
  return {
    ...incoming, ...local,
    compilerOptions: {
      ...local.compilerOptions, ...incoming.compilerOptions,
      paths: { ...local.compilerOptions?.paths, ...incoming.compilerOptions?.paths },
    },
  };
}

async function requireDirectory(file: string, optional = false) {
  const info = await stat(file);
  if (!info && optional) return;
  if (!info?.isDirectory()) throw new Error('Expected a local directory: ' + file);
}

async function requireFile(file: string, optional = false) {
  const info = await stat(file);
  if (!info && optional) return;
  if (!info?.isFile()) throw new Error('Expected a regular file: ' + file);
}

type RuntimeLoader = (root: string, entry: string) => Promise<unknown>;
type Replacement = { target: string; staged: string; backup: string; original: boolean; installed: boolean };

/** Stage the complete framework before replacing any existing files. */
async function replaceFramework(root: string, source: string) {
  const localManifest = await readJson<Manifest>(path.join(root, 'package.json'));
  const incoming = await readJson<Manifest>(path.join(source, 'package.json'));
  if (typeof incoming.version !== 'string' || !incoming.version.trim()) {
    throw new Error('The source project must declare its framework version in package.json.');
  }
  const projectFile = path.join(root, 'voyzu.project.json');
  const sourceProjectFile = path.join(source, 'voyzu.project.json');
  await requireFile(projectFile);
  await requireFile(sourceProjectFile);
  const localConfig = await readJson<{ voyzu?: Record<string, unknown>; [key: string]: unknown }>(projectFile);
  const localSettings = frameworkSettings(localConfig);
  const settings = frameworkSettings(await readJson(sourceProjectFile));
  const libraries = await selectLibraries(source, [], settings.frameworkLibraries);
  const updatedConfig = { ...localConfig, voyzu: { ...localSettings, frameworkLibraries: settings.frameworkLibraries } };
  const localTsConfig = await readJson<TsConfig>(path.join(root, 'tsconfig.json'));
  const incomingTsConfig = await readJson<TsConfig>(path.join(source, 'tsconfig.json'));
  const host = path.join(root, 'host');
  const libraryRoot = path.join(root, 'libraries');
  await requireDirectory(host);
  await requireDirectory(path.join(source, 'host'));
  await requireFile(path.join(source, 'host/package.json'));
  await requireDirectory(libraryRoot, true);
  for (const library of libraries) await requireDirectory(path.join(libraryRoot, library.name), true);
  for (const name of ['package.json', 'tsconfig.json', 'theme.css']) await requireFile(path.join(root, name), name === 'theme.css');
  const publicDir = path.join(host, 'public');
  await requireDirectory(publicDir, true);

  const stage = await mkdtemp(path.join(root, '.voyzu-update-'));
  const changes: Replacement[] = [];
  let keepRecoveryFiles = false;
  const add = (target: string, staged: string) => {
    changes.push({ target, staged, backup: path.join(stage, 'backup-' + changes.length), original: false, installed: false });
  };
  try {
    const stagedHost = path.join(stage, 'host');
    await mkdir(stagedHost);
    // Public assets belong to the project, not the source template's demo apps.
    for (const entry of await readdir(path.join(source, 'host'))) {
      if (entry !== 'public') await copySource(path.join(source, 'host', entry), path.join(stagedHost, entry));
    }
    if (await stat(publicDir)) {
      await cp(publicDir, path.join(stagedHost, 'public'), { recursive: true, verbatimSymlinks: true });
    } else await mkdir(path.join(stagedHost, 'public'));
    add(host, stagedHost);

    for (const library of libraries) {
      const staged = path.join(stage, 'library-' + library.name);
      await copySource(library.directory, staged);
      add(path.join(libraryRoot, library.name), staged);
    }
    const stagedManifest = path.join(stage, 'package.json');
    await writeJson(stagedManifest, mergeManifest(localManifest, incoming));
    add(path.join(root, 'package.json'), stagedManifest);
    const stagedConfig = path.join(stage, 'voyzu.project.json');
    await writeJson(stagedConfig, updatedConfig);
    add(projectFile, stagedConfig);
    const stagedTsConfig = path.join(stage, 'tsconfig.json');
    await writeJson(stagedTsConfig, mergeTsConfig(localTsConfig, incomingTsConfig));
    add(path.join(root, 'tsconfig.json'), stagedTsConfig);
    const theme = path.join(root, 'theme.css');
    if (!await stat(theme)) {
      await requireFile(path.join(source, 'theme.css'));
      const stagedTheme = path.join(stage, 'theme.css');
      await copySource(path.join(source, 'theme.css'), stagedTheme);
      add(theme, stagedTheme);
    }

    await mkdir(libraryRoot, { recursive: true });
    try {
      for (const change of changes) {
        if (await stat(change.target)) {
          await rename(change.target, change.backup);
          change.original = true;
        }
        await rename(change.staged, change.target);
        change.installed = true;
      }
    } catch (error) {
      // Recover the original project if a filesystem replacement fails.
      try {
        for (const change of changes.reverse()) {
          if (change.installed) await rm(change.target, { recursive: true, force: true });
          if (change.original) await rename(change.backup, change.target);
        }
      } catch (rollbackError) {
        keepRecoveryFiles = true;
        throw new Error('Framework update could not be restored. Recovery files retained at ' + stage, { cause: rollbackError });
      }
      throw error;
    }
  } finally {
    if (!keepRecoveryFiles) await rm(stage, { recursive: true, force: true });
  }
  return incoming.version;
}

export async function updateFramework(root: string, {
  loadRuntime, installDependencies = runNpm, repository = DEFAULT_REPOSITORY, localDir = false,
}: {
  loadRuntime: RuntimeLoader;
  installDependencies?: typeof runNpm;
  repository?: string;
  localDir?: boolean;
}) {
  const frameworkSource = localDir ? path.resolve(root, '..', 'voyzu-applications') : repository;
  if (localDir) {
    await requireDirectory(frameworkSource);
    if (await realpath(frameworkSource) === await realpath(root)) {
      throw new Error('--local-dir requires a separate voyzu-applications directory alongside the project.');
    }
    console.log('[voyzu] Using local framework source: ' + frameworkSource);
  }
  const version = await withRepositorySource(frameworkSource, source => operation('Updating Voyzu framework', () => replaceFramework(root, source)));
  await installDependencies(['install', '--foreground-scripts'], { cwd: root });
  const { replaceApplicationAssets } = await loadRuntime(root, 'lifecycle/replace-assets') as {
    replaceApplicationAssets: (root: string) => Promise<unknown>;
  };
  await operation('Refreshing public assets', () => replaceApplicationAssets(root));
  const { compose } = await loadRuntime(root, 'composition') as { compose: (root: string) => Promise<unknown> };
  await operation('Composing project', () => compose(root));
  return version;
}
