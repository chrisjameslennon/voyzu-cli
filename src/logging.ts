import { appendFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const loggingCommands = new Set(['create-project', 'update-framework', 'install', 'install-local-deps', 'add-app', 'update-app', 'create-app', 'copy-local-deps']);
let verbose = false;
let logfile: string | undefined;
let terminalWrite: typeof process.stderr.write | undefined;
export function configureLogging(command: string, args: string[]) {
  if (!loggingCommands.has(command)) return args;
  terminalWrite = process.stderr.write.bind(process.stderr);
  verbose = args.includes('--verbose');
  if (args.includes('--log')) {
    logfile = path.resolve('voyzu-install-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
    appendFileSync(logfile, 'Voyzu ' + command + ' started ' + new Date().toISOString() + '\n');
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream);
      stream.write = function(chunk, ...rest) {
        appendFileSync(logfile!, typeof chunk === 'string' ? chunk : Buffer.from(chunk));
        return typeof rest[0] === 'function' ? original(chunk, rest[0]) : original(chunk, rest[0], typeof rest[1] === 'function' ? rest[1] as (err?: Error | null) => void : undefined);
      };
    }
    console.log('[voyzu] Installation log: ' + logfile);
  }
  return args.filter(arg => arg !== '--verbose' && arg !== '--log');
}
export function detail(line: string) {
  if (verbose) process.stderr.write(line + '\n');
  else if (logfile) appendFileSync(logfile, line + '\n');
}
export function isVerbose() { return verbose; }

export function estimatePackages(cwd: string) {
  try {
    const lock = JSON.parse(readFileSync(path.join(cwd, 'package-lock.json'), 'utf8'));
    function matches(values: string[] | undefined, actual: string) {
      if (!values) return true;
      if (values.includes('!' + actual)) return false;
      const allowed = values.filter(value => !value.startsWith('!'));
      return allowed.length === 0 || allowed.includes(actual);
    }
    const entries = Object.entries<{link?:boolean; os?:string[]; cpu?:string[]}>(lock.packages ?? {});
    // Exclude unselected workspace links and platform-incompatible packages.
    // Shared transitive dependencies may still be pruned by npm.
    const pending = entries.filter(([key, pkg]) => {
      if (!key.includes('node_modules/') || pkg.link) return false;
      if (!matches(pkg.os, process.platform) || !matches(pkg.cpu, process.arch)) return false;
      if (existsSync(path.join(cwd, key))) return false;
      if (key.startsWith('applications/')) {
        const application = key.split('/').slice(0, 2).join('/');
        if (!existsSync(path.join(cwd, application))) return false;
      }
      return true;
    });
    return pending.length || undefined;
  } catch { return undefined; }
}

export function progressWrite(value: string) {
  // Bypass diagnostic file mirroring for transient terminal animation.
  (terminalWrite ?? process.stderr.write.bind(process.stderr))(value);
}
export function directPackages(cwd: string) {
  const read = (folder: string) => {
    try { return JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')); }
    catch { return {}; }
  };
  const root = read(cwd);
  // Preserve display order: core, development, then application dependencies.
  const groups = [
    { title: 'Core dependencies', names: new Set(Object.keys({ ...root.dependencies, ...root.optionalDependencies })) },
    { title: 'Development dependencies', names: new Set(Object.keys(root.devDependencies ?? {})) },
    { title: 'Application dependencies', names: new Set<string>() },
  ];
  const folders = [path.join(cwd, 'host')];
  try {
    for (const entry of readdirSync(path.join(cwd, 'applications'), { withFileTypes: true })) {
      if (entry.isDirectory()) folders.push(path.join(cwd, 'applications', entry.name));
    }
  } catch {}
  for (const folder of folders) {
    const pkg = read(folder);
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) groups[2].names.add(name);
    for (const name of Object.keys(pkg.devDependencies ?? {})) groups[1].names.add(name);
  }
  const seen = new Set<string>();
  return groups.map(group => ({
    title: group.title,
    names: [...group.names].sort().filter(name => {
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    }),
  })).filter(group => group.names.length);
}
