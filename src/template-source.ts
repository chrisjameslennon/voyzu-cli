import { cp, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { discoverApplications } from './application-discovery.ts';

const exists = async (file: string) => lstat(file).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

// Templates are source trees: never transfer installed packages, secrets or runtime state.
export async function copySource(source: string, destination: string) {
  await cp(source, destination, {
    recursive: true,
    filter: async file => {
      const name = path.basename(file);
      if (['.git', '.next', '.generated', 'node_modules', 'app-data', '.worktrees', 'package-lock.json'].includes(name) ||
          name.endsWith('.tsbuildinfo') || (name.startsWith('.env') && !/\.(example|sample|template)$/.test(name))) return false;
      if ((await lstat(file)).isSymbolicLink()) throw new Error(`Template symlinks are not supported: ${file}`);
      return true;
    },
  });
}

export async function selectApplications(source: string, config: {applications: {entry:string;name?:string;omit?:boolean}[];authenticatingApplication?:string}) {
  if (!config || !Array.isArray(config.applications) || typeof config.authenticatingApplication !== 'string') {
    throw new Error('The template profile must declare applications and authenticatingApplication.');
  }
  const available = new Map((await discoverApplications(source)).map(app => [app.folder, app]));
  const selected: (Awaited<ReturnType<typeof discoverApplications>>[number] & { registration: {entry:string;name?:string;omit?:boolean} })[] = [];
  const configured = new Set<string>();
  for (const registration of config.applications) {
    if (!registration || typeof registration !== 'object' ||
        (registration.omit !== undefined && typeof registration.omit !== 'boolean') ||
        typeof registration.entry !== 'string' ||
        !/^\.\/applications\/[A-Za-z0-9][A-Za-z0-9._-]*\/application\.(ts|mjs|js)$/.test(registration.entry)) {
      throw new Error('Template applications must use ./applications/<folder>/application.ts, .mjs or .js entries.');
    }
    const folder = registration.entry.split('/')[2];
    if (registration.omit === true) continue;
    const app = available.get(folder);
    if (!app) throw new Error(`Application not found: ${folder}`);
    if (configured.has(app.manifest.name)) throw new Error(`Duplicate profile application: ${app.manifest.name}`);
    if (registration.name && registration.name !== app.manifest.name) throw new Error(`Application name disagrees with ${folder}/package.json`);
    if (!await exists(path.join(source, registration.entry))) throw new Error(`Missing application entry: ${app.name}`);
    configured.add(app.name);
    selected.push({ ...app, registration });
  }
  if (!configured.has(config.authenticatingApplication ?? '')) throw new Error('The authenticating application must be enabled by the template profile.');
  return selected;
}


type FrameworkSettings = { frameworkLibraries: string[]; [key: string]: unknown };

export function frameworkSettings(config: unknown): FrameworkSettings {
  const settings = (config as { voyzu?: FrameworkSettings } | null)?.voyzu;
  const names = settings?.frameworkLibraries;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      !Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(name))) {
    throw new Error('voyzu.project.json: voyzu.frameworkLibraries must be a non-empty array of library folder names');
  }
  if (new Set(names).size !== names.length) throw new Error('voyzu.project.json: duplicate framework library');
  return settings;
}

// Applications declare additional shared source folders. Existing local libraries
// are reused rather than overwritten.
export async function selectLibraries(source: string, manifests: {name?:string;voyzu?:{libraries?:string[]}}[], frameworkLibraries: string[] = []) {
  const names = new Set<string>(frameworkLibraries);
  for (const manifest of manifests) {
    const declared = manifest.voyzu?.libraries ?? [];
    if (!Array.isArray(declared) || declared.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(name))) {
      throw new Error(`${manifest.name}: voyzu.libraries must be an array of library folder names`);
    }
    if (new Set(declared).size !== declared.length) throw new Error(`${manifest.name}: duplicate library dependency`);
    declared.forEach(name => names.add(name));
  }
  const base = path.join(source, 'libraries');
  if (names.size && (!(await exists(base)) || !(await lstat(base)).isDirectory())) throw new Error('Template libraries/ must be a local directory.');
  const selected = [];
  for (const name of names) {
    const directory = path.join(base, name);
    if (!(await exists(directory)) || !(await lstat(directory)).isDirectory()) throw new Error(`Required template library is missing or not a local directory: libraries/${name}`);
    selected.push({ name, directory });
  }
  return selected;
}

export async function copyLibraries(libraries: {name:string;directory:string}[], destination: string) {
  if (!libraries.length) return;
  const base = path.join(destination, 'libraries');
  if (await exists(base)) {
    if (!(await lstat(base)).isDirectory()) throw new Error('Project libraries/ must be a local directory.');
  } else await mkdir(base);
  const missing = [];
  for (const library of libraries) {
    const target = path.join(base, library.name);
    if (await exists(target)) {
      if (!(await lstat(target)).isDirectory()) throw new Error(`Project library is not a local directory: libraries/${library.name}`);
      continue;
    }
    missing.push({ ...library, target });
  }
  for (const library of missing) await copySource(library.directory, library.target);
}
