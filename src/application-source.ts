import { DEFAULT_REPOSITORY, repositoryReference } from './repository-reference.ts';
import { withRepositorySource } from './repository-source.ts';
import { discoverApplications, applicationEntry } from './application-discovery.ts';
import { readdir, readFile, writeFile, lstat, rename, mkdtemp, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { copySource, selectLibraries, copyLibraries } from './template-source.ts';
import { validateInstallation } from './preflight.ts';
import { runNpm } from './npm.ts';
import { resolveApplication } from './application-resolver.ts';

const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const exists = async (file: string) => lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

async function renameTemplate(directory: string, folder: string, name: string) {
  const title = folder.split('-').filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await renameTemplate(file, folder, name);
    else if (/\.(ts|tsx|mjs|json|md|css)$/.test(entry.name)) {
      const content = await readFile(file, 'utf8');
      await writeFile(file, content.replaceAll('@voyzu/application-template', name)
        .replaceAll('application-template', folder).replaceAll('Application Template', title));
    }
  }
}

type RuntimeLoader = (root: string, entry: string) => Promise<unknown>;
type Registration = { entry: string; omit?: boolean };

// Build the replacement before touching the original application. Keep the local
// folder name so that project registrations and references continue to work.
async function replaceApplicationSource(root: string, source: string, target: string, prepare: (staged: string) => Promise<void>, replacing: boolean) {
  const stage = await mkdtemp(path.join(root, '.voyzu-app-'));
  const staged = path.join(stage, 'source');
  const backup = path.join(stage, 'backup');
  let keepBackup = false;
  try {
    await copySource(source, staged);
    await prepare(staged);
    if (replacing) await rename(target, backup);
    try { await rename(staged, target); }
    catch (error) {
      if (replacing) {
        try { await rename(backup, target); }
        catch (rollbackError) {
          keepBackup = true;
          throw new Error('Application replacement could not be restored. Recovery files retained at ' + stage, { cause: rollbackError });
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await rm(stage, { recursive: true, force: true });
  }
}

export async function applicationCommand(root: string, command: string, args: string[], {
  loadRuntime, runNpm: installDependencies = runNpm, fromRemote = false, localDir = false,
  confirmReinstall = async () => false,
}: {
  loadRuntime: RuntimeLoader; runNpm?: typeof runNpm; fromRemote?: boolean; localDir?: boolean;
  confirmReinstall?: (name: string) => Promise<boolean>;
}) {
  const creating = command === 'create-app';
  const updating = command === 'update-app';
  const fetching = command === 'fetch-app';
  const reference = creating ? '' : repositoryReference(args[0] ?? '');
  const source = creating ? null : /^(https?:\/\/.+):([^:]+)$/.exec(reference);
  if (!creating && !source) throw new Error(`Use voyzu ${command} <repository>:<application>, for example https://github.com/chrisjameslennon/voyzu-applications:widgets.`);
  if (localDir && /^https?:\/\//i.test(args[0] ?? '')) throw new Error('--local-dir accepts an application identifier, not a repository URL.');
  const packageName = creating ? args[0] : '';
  if (creating && (typeof packageName !== 'string' || packageName.length > 214 ||
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(packageName) ||
      ['node_modules', 'favicon.ico'].includes(packageName))) throw new Error('Invalid application package name. Supply a lowercase name such as catalog or @voyzu/catalog (maximum 214 characters).');
  const folder = creating ? packageName.replace(/^@/, '').replace('/', '-') : '';
  const base = path.join(root, 'applications');
  if ((await lstat(base)).isSymbolicLink()) throw new Error('applications/ must not be a symlink.');
  if (creating && await exists(path.join(base, folder))) throw new Error(`Application folder already exists: ${path.join(base, folder)}`);
  const repository = creating
    ? (!fromRemote && await exists(path.join(base, 'application-template/application.ts')) ? root : DEFAULT_REPOSITORY)
    : localDir ? path.resolve(root, '..', 'voyzu-applications') : source![1];
  if (localDir) {
    if (!(await exists(repository)) || !(await lstat(repository)).isDirectory() ||
        await realpath(repository) === await realpath(root)) {
      throw new Error('--local-dir requires a separate voyzu-applications directory alongside the project.');
    }
    console.log('[voyzu] Using local application source: ' + repository);
  }
  const sourceIdentifier = source?.[2] ?? '';
  const configFile = path.join(root, 'voyzu.project.json');
  const config: { applications: Registration[] } = await readJson(configFile);
  const copied = await withRepositorySource(repository, async source => {
    const localApps = await discoverApplications(root);
    const identifier = creating ? 'application-template' : sourceIdentifier;
    const localMatches = updating ? localApps.filter(app => app.name === identifier || app.folder === identifier) : [];
    if (localMatches.length > 1) throw new Error(`Ambiguous application identifier "${identifier}".`);
    const resolved = await resolveApplication(source, localMatches[0]?.name ?? identifier);
    const sourceFolder = resolved.folder;
    const entry = await applicationEntry(source, sourceFolder);
    const targetName = creating ? packageName : resolved.name;
    const local = new Map(localApps.map(app => [app.name, app.folder]));
    const existingFolder = local.get(targetName);
    if (existingFolder && (creating || fetching)) throw new Error(`Application ${targetName} is already present at applications/${existingFolder}. Use voyzu install ${targetName}.`);
    if (updating && !existingFolder) throw new Error(`Application ${targetName} is not present. Use voyzu add-app ${identifier}.`);
    const targetFolder = existingFolder ?? (creating ? folder : sourceFolder);
    const target = path.join(base, targetFolder);
    if (!existingFolder && await exists(target)) throw new Error(`Application folder already exists: ${target}`);
    if (existingFolder && command === 'add-app' && !await confirmReinstall(targetName)) return undefined;
    const libraries = await selectLibraries(source, [resolved.manifest]);
    await replaceApplicationSource(root, resolved.directory, target, async staged => {
      if (creating) await renameTemplate(staged, folder, packageName);
      if (existingFolder && !fetching && !updating) await validateInstallation(root, [staged]);
      await copyLibraries(libraries, root);
    }, !!existingFolder);
    console.log(`${updating ? 'Updated' : 'Fetched'} ${targetName}`);
    return { name: targetName, directory: target, replacing: !!existingFolder, entry: entry.replace(`/applications/${sourceFolder}/`, `/applications/${targetFolder}/`) };
  });
  if (!copied) return false;
  if (fetching) return true;
  if (!updating && !copied.replacing) await validateInstallation(root, [copied.directory]);
  const registration = config.applications.find(item => path.dirname(path.resolve(root, item.entry)) === path.resolve(copied.directory));
  // Updating source preserves the application's current registration and enabled state.
  const entryChanged = registration && path.resolve(root, registration.entry) !== path.resolve(root, copied.entry);
  if (registration) {
    if (entryChanged) registration.entry = copied.entry;
    if (!updating) delete registration.omit;
  } else if (!updating) config.applications.push({ entry: copied.entry });
  if (!updating || entryChanged) {
    const staged = configFile + '.' + randomUUID() + '.tmp';
    await writeFile(staged, JSON.stringify(config, null, 2) + '\n');
    await rename(staged, configFile);
  }
  await installDependencies(['install', '--foreground-scripts'], { cwd: root });
  if (updating) {
    // Source copies omit generated files; compile before loading contracts or assets.
    const app = { name: copied.name, directory: copied.directory, entry: path.resolve(root, copied.entry) };
    type ApplicationSource = typeof app;
    const { declaredDataModelsDirectory } = await loadRuntime(root, 'composition/data-model-directory') as {
      declaredDataModelsDirectory: (app: ApplicationSource) => string | undefined;
    };
    const dataModelsDirectory = declaredDataModelsDirectory(app);
    if (dataModelsDirectory !== undefined) {
      const { compileApplicationModel } = await loadRuntime(root, 'lifecycle/compile-models') as {
        compileApplicationModel: (root: string, app: ApplicationSource, definition: { dataModelsDirectory: string }) => Promise<unknown>;
      };
      await compileApplicationModel(root, app, { dataModelsDirectory });
    }
    if (registration && registration.omit !== true) {
      const { replaceApplicationAssets } = await loadRuntime(root, 'lifecycle/replace-assets') as {
        replaceApplicationAssets: (root: string, name: string) => Promise<unknown>;
      };
      await replaceApplicationAssets(root, copied.name);
    }
    const { compose } = await loadRuntime(root, 'composition') as { compose: (root: string) => Promise<unknown> };
    await compose(root);
  } else {
    const { installApplications } = await loadRuntime(root, 'lifecycle/install') as {
      installApplications: (root: string, options: { runNpm: typeof runNpm; names: string[] }) => Promise<unknown>;
    };
    await installApplications(root, { runNpm: installDependencies, names: [copied.name] });
  }
  return true;
}
