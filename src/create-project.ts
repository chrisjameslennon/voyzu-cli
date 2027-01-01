import { repositoryReference } from './repository-reference.ts';
import { withRepositorySource } from './repository-source.ts';
import { copySource, selectApplications, selectLibraries, copyLibraries, frameworkSettings } from './template-source.ts';
import { mkdir, readdir, readFile, writeFile, lstat, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { validateInstallation } from './preflight.ts';
import { runNpm } from './npm.ts';
import { localDependencies, validateLocalLibraries } from './local-dependencies.ts';

import { success } from './presentation.ts';

const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2) + '\n');
const exists = async (file: string) => lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

// Existing empty folders and Git working trees without project files are valid targets.
async function validateDestination(destination: string) {
  const stat = await lstat(destination).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(`Target folder is not a directory: ${destination}`);
  if ((await readdir(destination)).some(entry => entry !== '.git')) {
    throw new Error(`Target folder is not empty: ${destination}`);
  }
  return true;
}

/** A colon in the URL path selects a profile, not a colon in the host's port. */
function projectReference(specification: string) {
  const invalid = () => new Error('Use an HTTP or HTTPS repository URL with an optional :<profile>, or a profile name from the default Voyzu repository.');
  if (!/^https?:\/\//i.test(specification) && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(specification)) throw invalid();
  let url: URL;
  try { url = new URL(repositoryReference(specification)); }
  catch { throw invalid(); }
  if (!['http:', 'https:'].includes(url.protocol)) throw invalid();
  if (url.username || url.password || url.search || url.hash) throw new Error('Repository URLs must not contain credentials, queries or fragments.');
  const separator = url.pathname.lastIndexOf(':');
  if (separator < 0) {
    if (!/^https?:\/\//i.test(specification)) throw invalid();
    return { repository: url.href, profile: undefined };
  }
  const profile = url.pathname.slice(separator + 1);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(profile)) throw invalid();
  url.pathname = url.pathname.slice(0, separator);
  return { repository: url.href, profile };
}

async function sourceConfigPath(source: string, profile?: string) {
  const profiles = path.join(source, 'profiles');
  if (profile !== undefined) {
    const relative = `profiles/${profile}.json`;
    if (!await exists(path.join(source, relative))) throw new Error(`Template profile not found: ${relative}`);
    if (!(await lstat(profiles)).isDirectory()) throw new Error('Source profiles/ must be a local directory.');
    return relative;
  }
  if (await exists(profiles)) {
    if (!(await lstat(profiles)).isDirectory()) throw new Error('Source profiles/ must be a local directory.');
    const entries = await readdir(profiles, { withFileTypes: true });
    if (entries.some(entry => entry.name.endsWith('.json') &&
        (entry.isFile() || entry.isSymbolicLink()))) {
      throw new Error('The source repository contains project profiles. You must specify a profile name when creating a project from this repository.');
    }
  }
  if (!await exists(path.join(source, 'voyzu.project.json'))) {
    throw new Error('The source repository does not contain voyzu.project.json. Specify a repository containing a project configuration or a named profile.');
  }
  return 'voyzu.project.json';
}

/** @param {string} specification
 * @param {{name: string, localDir?: boolean, loadRuntime: (root: string, entry: string) => Promise<any>}} options
 */
export async function createProject(specification: string, { name, localDir = false, loadRuntime, repositorySource = withRepositorySource, installDependencies = runNpm }: {name?:string;localDir?:boolean;loadRuntime:(root:string,entry:string)=>Promise<{installApplications:(root:string,options:{runNpm:typeof runNpm})=>Promise<unknown>}>;repositorySource?:typeof withRepositorySource;installDependencies?:typeof runNpm}) {
  if (!name || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error('--name must be a lowercase folder name using letters, numbers, hyphens or underscores.');
  const { repository, profile } = projectReference(specification);
  const destination = path.resolve(name);
  await validateDestination(destination);
  if (localDir) await validateLocalLibraries(path.dirname(destination));

  const started = Date.now();
  console.log(`[voyzu] Creating project ${destination} from ${profile ? 'profile ' + profile : 'voyzu.project.json'} (local-dir: ${localDir})`);
  return await repositorySource(repository, async source => {
      console.log('[voyzu] Repository ready; resolving configuration, applications and libraries');
      const configPath = await sourceConfigPath(source, profile);
      const configFile = path.join(source, configPath);
      if (!(await lstat(configFile)).isFile()) throw new Error('Source project configuration must be a regular file: ' + configPath);
      const config = await readJson(configFile);
      const projectFile = path.join(source, 'voyzu.project.json');
      if (!(await exists(projectFile)) || !(await lstat(projectFile)).isFile()) throw new Error('The source repository must contain a regular voyzu.project.json with framework library declarations.');
      const settings = frameworkSettings(profile === undefined ? config : await readJson(projectFile));
      if (profile !== undefined && Object.hasOwn(config, 'voyzu')) throw new Error('Project profiles must not declare voyzu settings; use voyzu.project.json.');
      const applications = await selectApplications(source, config);
      const manifest = await readJson(path.join(source, 'package.json'));
      const libraries = await selectLibraries(source, applications.map(app => app.manifest), settings.frameworkLibraries);
      if (!await exists(path.join(source, 'host/package.json'))) throw new Error('Template has no Host package.json.');
      if (localDir) {
        const declared = { ...manifest.dependencies, ...manifest.devDependencies };
        for (const library of ['cli', 'simple-cdl-parser']) {
          if (!declared[`@voyzu/${library}`]) throw new Error(`The development template must declare @voyzu/${library} in its root package.json.`);
        }
      }
      // Recheck the destination after downloading so new files are not overwritten.
      console.log(`[voyzu] Copying Host, ${applications.length} applications and source libraries`);
      if (!await validateDestination(destination)) await mkdir(destination);
      for (const entry of await readdir(source, { withFileTypes: true })) {
        if (entry.isFile() && !['package.json', 'voyzu.project.json', 'AGENTS.md', '.env.example'].includes(entry.name)) {
          await copySource(path.join(source, entry.name), path.join(destination, entry.name));
        }
      }
      const lockfile = path.join(source, 'package-lock.json');
      if (await exists(lockfile)) {
        if (!(await lstat(lockfile)).isFile()) throw new Error('Template lockfile must be a regular file.');
        await copyFile(lockfile, path.join(destination, 'package-lock.json'));
        console.log('[voyzu] Copied template package-lock.json');
      }
      for (const folder of ['host']) {
        if (await exists(path.join(source, folder))) await copySource(path.join(source, folder), path.join(destination, folder));
      }
      for (const app of applications) {
        console.log(`[voyzu] Copying application ${app.folder}`);
        await copySource(app.directory, path.join(destination, 'applications', app.folder));
      }
      console.log('[voyzu] Copying source libraries');
      await copyLibraries(libraries, destination);
      console.log('[voyzu] Writing project manifests and configuration');
      manifest.name = name;
      manifest.private = true;
      manifest.workspaces = ['host', 'applications/*'];
      await writeJson(path.join(destination, 'package.json'), manifest);
      const active = { ...config, voyzu: settings, applications: applications.map(app => app.registration), ...(profile !== undefined ? { composedFromProfile: configPath } : {}) };
      await writeJson(path.join(destination, 'voyzu.project.json'), active);
      await mkdir(path.join(destination, 'app-data'));
      const envTemplate = path.join(source, '.env.example');
      if (await exists(envTemplate)) {
        if (!(await lstat(envTemplate)).isFile()) throw new Error('Environment template must be a regular file.');
        const template = await readFile(envTemplate, 'utf8');
        await writeFile(path.join(destination, '.env'), template.replaceAll('{{PROJECT_NAME}}', name), { flag: 'wx' });
      }
      await validateInstallation(destination);
      console.log('[voyzu] Installing npm dependencies');
      if (localDir) await localDependencies(destination, { install: true, retainLocalLockfile: true });
      else await installDependencies(['install', '--foreground-scripts'], { cwd: destination });
      console.log('[voyzu] Loading Runtime installation module');
      const { installApplications } = await loadRuntime(destination, 'lifecycle/install');
      console.log('[voyzu] Installing applications and composing project');
      await installApplications(destination, { runNpm: installDependencies });
      console.log(`[voyzu] Project creation completed in ${((Date.now() - started) / 1000).toFixed(2)}s`);
      console.log(`Created ${destination}`);
      success('Installation successful.');
      console.log(`To run:\n  cd ${name}\n  npm run dev`);
    });
}
