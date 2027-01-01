import path from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { validateInstallation } from './preflight.ts';
import { runNpm } from './npm.ts';
import { configureLogging } from './logging.ts';
import { resolveApplication } from './application-resolver.ts';
import { frameworkSettings } from './template-source.ts';

import { success, operation, spinningOperation } from './presentation.ts';
import { formatDependencyListStatus } from './dependency-status.ts';

const help = `Voyzu CLI

Usage: voyzu <command> [arguments]

Project commands:
  create-project       Create a new Voyzu project
  update-framework     Update the Voyzu Framework
  compose              Compose enabled applications

Application commands:
  create-app           Create and install a new application
  add-app              Fetch and install an application
  update-app           Update application source without reinstalling
  fetch-app            Fetch an application without installing
  install              Install one or all enabled applications
  uninstall            Uninstall an application
  list-apps            List local applications
  replace-assets       Replace published public assets

Data models and scripts:
  compile-model        Compile Simple CDL data models
  run-script           Execute an application script
  list-scripts         List available application scripts

Dependency management:
  deps list            List core dependencies and their versions
  deps validate        Validate project dependencies
  deps outdated        Check for available dependency updates
  deps update          Update dependencies within declared ranges

Local library development:
  copy-local-deps      Copy updated local library source
  install-local-deps   Install local library packages

Other commands:
  -h, --help           Display available commands
  -v, --version        Display the installed CLI version

Command reference:
  https://voyzu.org/guides/developing-an-application/commands
`;

function options(args: string[], valueOptions: string[] = [], flags: string[] = [], count: number | null = 0) {
  const values: Record<string, string | undefined> = {}, positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (valueOptions.includes(arg)) {
      if (values[arg] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Supply one value for ${arg}`);
      values[arg] = args[++i];
    } else if (flags.includes(arg)) values[arg] = 'true';
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (count !== null && positional.length !== count) throw new Error(`Expected ${count} required argument(s).\n${help}`);
  return { values, positional };
}

function project(folder = process.cwd()) {
  let root = path.resolve(folder);
  while (!existsSync(path.join(root, 'voyzu.project.json'))) {
    const parent = path.dirname(root);
    if (parent === root) throw new Error(`No voyzu.project.json found above ${folder}.`);
    root = parent;
  }
  return root;
}

async function loadRuntime(root: string, entry: string) {
  const { tsImport } = await import('tsx/esm/api');
  const config = path.join(root, 'tsconfig.json');
  const aliases = JSON.parse(readFileSync(config, 'utf8')).compilerOptions?.paths;
  // These internal model helpers are also present in existing projects without aliases.
  const modelHelpers: Record<string, string> = {
    'composition/data-model-directory': './libraries/runtime/src/composition/data-model-directory.ts',
    'lifecycle/compile-models': './libraries/runtime/src/lifecycle/compile-models.ts',
  };
  const target = aliases?.['@voyzu/runtime/' + entry]?.[0] ?? modelHelpers[entry];
  if (typeof target !== 'string') throw new Error(`Missing Runtime source alias @voyzu/runtime/${entry} in ${config}`);
  const source = path.resolve(root, target);
  if (!existsSync(source)) throw new Error(`Runtime source is missing: ${source}`);
  return tsImport(pathToFileURL(source).href, { parentURL: import.meta.url, tsconfig: config });
}

type DependencyRow = {name:string; installed:string; current:string; latest:string; wanted:string[]; declared?:string; category:string};
type RangeConflict = {name:string;message:string};
function isOutdated(row: Pick<DependencyRow, 'installed'|'current'|'wanted'>) {
  const installed = row.installed ?? row.current;
  if (installed === 'unknown' || installed === 'multiple') return false;
  return row.wanted.some(version => version !== installed);
}

async function confirmUpdate(prompt = 'Do you want to continue (Y)? ') {
  const input = process.stdin;
  if (!input.isTTY || !input.setRawMode) {
    console.log('Update cancelled: an interactive terminal is required.');
    return false;
  }
  process.stdout.write(prompt);
  const wasRaw = input.isRaw;
  try {
    input.setRawMode(true);
    input.resume();
    const key = await new Promise(resolve => input.once('data', resolve));
    return String(key).toLowerCase() === 'y';
  } finally {
    input.setRawMode(!!wasRaw);
    input.pause();
    console.log('');
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && ['-v', '--version'].includes(args[0])) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(version);
    return;
  }
  if (!args.length || (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]))) { console.log(help); return; }
  const [command, ...rest] = args;
  if (['create-app', 'fetch-app', 'add-app', 'update-app'].includes(command)) {
    const { positional, values } = options(rest, [], command === 'create-app' ? ['--from-remote'] : command === 'fetch-app' ? [] : ['--local-dir'], 1);
    const { applicationCommand } = await import('./application-source.ts');
    const messages: Record<string, string[]> = {
      'create-app': ['Creating application', 'Application created.'],
      'fetch-app': ['Fetching application', 'Application fetched.'],
      'add-app': ['Adding application', 'Application installed.'],
      'update-app': ['Updating application', 'Application updated.'],
    };
    const [message, confirmation] = messages[command];
    const completed = await operation(message, () => applicationCommand(project(), command, positional, {
      loadRuntime, fromRemote: !!values['--from-remote'], localDir: !!values['--local-dir'],
      confirmReinstall: async name => {
        console.log(name + ' already exists. Reinstalling will overwrite its application folder and run all of its installation processes.');
        return confirmUpdate('Do you want to reinstall ' + name + ' (Y/N)? ');
      },
    }));
    if (!completed) {
      console.log('Reinstallation cancelled.');
      return;
    }
    success(confirmation);
    if (command === 'fetch-app') console.log('To install:\n  voyzu install ' + positional[0].slice(positional[0].lastIndexOf(':') + 1));
    if (command === 'create-app') {
      const folder = positional[0].replace(/^@/, '').replace('/', '-');
      console.log('To get started:\n  Open /' + folder + ' and edit applications/' + folder + '/modules/welcome/page.tsx.');
    }
    return;
  }
  if (command === 'update-framework') {
    const { values } = options(rest, ['--project'], ['--local-dir'], 0);
    const root = project(values['--project']);
    if (!existsSync(path.join(root, '.git'))) {
      console.log('You do not appear to have any source control enabled for this project. Voyzu framework files will be overwritten and any changes you have made to these files will be lost.');
      if (!await confirmUpdate('Proceed (Y)? ')) {
        console.log('Update cancelled.');
        return;
      }
    }
    const { updateFramework } = await import('./update-framework.ts');
    const version = await updateFramework(root, { loadRuntime, localDir: !!values['--local-dir'] });
    success(`Voyzu Framework updated to ${version}`);
    return;
  }
  if (command === 'create-project') {
    const { values, positional } = options(rest, ['--name'], ['--local-dir'], 1);
    const { createProject } = await import('./create-project.ts');
    return createProject(positional[0], { name: values['--name'], localDir: !!values['--local-dir'], loadRuntime });
  }
  if (command === 'run-script' || command === 'list-scripts') {
    const tail = rest;
    if (tail.length === 1 && ['--help', '-h'].includes(tail[0])) {
      console.log('Usage: voyzu run-script <application-identifier> <script-name> [-- <args...>]\n       voyzu list-scripts <application-identifier>');
      return;
    }
    const root = project();
    const runtime = await loadRuntime(root, 'lifecycle/scripts');
    if (command === 'list-scripts') {
      options(tail, [], [], 1);
      const app = await resolveApplication(root, tail[0]);
      for (const name of await runtime.listApplicationScripts(root, app.name)) console.log(name);
      return;
    }
    const boundary = tail.indexOf('--');
    const commandArgs = boundary < 0 ? tail : tail.slice(0, boundary);
    const scriptArgs = boundary < 0 ? [] : tail.slice(boundary + 1);
    if (commandArgs.length !== 2 || commandArgs.some(value => !value || value.startsWith('--'))) throw new Error('Usage: voyzu run-script <application-identifier> <script-name> [-- <args...>]');
    const app = await resolveApplication(root, commandArgs[0]);
    await operation('Running script ' + commandArgs[1], () => runtime.runApplicationScript(root, app.name, commandArgs[1], scriptArgs));
    success('Script completed.');
    return;
  }
  if (['copy-local-deps', 'install-local-deps'].includes(command)) {
    const { values } = options(rest, ['--source']);
    const { localDependencies } = await import('./local-dependencies.ts');
    const install = command === 'install-local-deps';
    await operation(install ? 'Installing local dependencies' : 'Updating local dependencies', () => localDependencies(project(), { source: values['--source'], install }));
    success(install ? 'Local dependencies installed.' : 'Local dependencies updated.');
    return;
  }
  if (command === 'deps' && ['outdated', 'update', 'list'].includes(rest[0])) {
    const { values } = options(rest.slice(1), ['--project']);
    const root = project(values['--project']);
    const { outdatedProjectDependencies, listCoreProjectDependencies, dependencyRangeConflicts } = await loadRuntime(root, 'project/dependencies');
    const declaredConflicts: RangeConflict[] = dependencyRangeConflicts(root);
    if (rest[0] === 'update' && declaredConflicts.length) {
      throw new Error('Dependency update blocked:\n' + declaredConflicts.map(issue => '  ' + issue.message).join('\n'));
    }
    if (rest[0] === 'list') {
      const rows: (DependencyRow & { status: string })[] = await spinningOperation('Checking available dependency versions', () => listCoreProjectDependencies(root));
      const conflicts: RangeConflict[] = dependencyRangeConflicts(root, rows);
      const blocked = new Set(conflicts.map(issue => issue.name));
      if (!rows.length) { console.log('No core dependencies declared'); return; }
      console.log('Core dependencies (' + rows.length + ')');
      const headings = ['Package', 'Declared', 'Installed', 'Wanted', 'Latest', 'Status'];
      const cells = rows.map(row => [row.name, row.declared ?? '—', row.installed, row.wanted.join(', ') || '—', row.latest, blocked.has(row.name) ? 'Blocked' : row.status]);
      const widths = headings.map((heading, i) => Math.max(heading.length, ...cells.map(row => row[i].length)));
      const useColor = !!process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
      for (const [index, row] of [headings, ...cells].entries()) {
        console.log(row.map((value, i) => (index && i === 5 ? formatDependencyListStatus(value, useColor) : value) + ' '.repeat(widths[i] - value.length)).join('  ').trimEnd());
      }
      for (const issue of conflicts.filter(issue => rows.some(row => row.name === issue.name))) console.log('  ' + issue.message);
      return;
    }
    const rows: DependencyRow[] = await spinningOperation('Checking available dependency versions', () => outdatedProjectDependencies(root));
    const conflicts: RangeConflict[] = dependencyRangeConflicts(root, rows);
    const blocked = new Set(conflicts.map(issue => issue.name));
    const color = (value: string, code: string | number) => process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' ? '\x1b[' + code + 'm' + value + '\x1b[0m' : value;
    const majorVersion = (version: string) => {
      const match = /^v?(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version);
      return match ? Number(match[1]) : undefined;
    };
    const hasNewMajor = (row: Pick<DependencyRow,'latest'|'installed'|'current'>) => {
      const latest = majorVersion(row.latest);
      const installed = majorVersion(row.installed ?? row.current);
      return latest !== undefined && installed !== undefined && latest > installed;
    };
    const isMajorUpgrade = (row: Pick<DependencyRow,'installed'|'current'>, version: string) => {
      const installed = majorVersion(row.installed ?? row.current);
      const target = majorVersion(version);
      return installed !== undefined && target !== undefined && target > installed;
    };
    if (rest[0] === 'update') {
      if (conflicts.length) throw new Error('Dependency update blocked:\n' + conflicts.map(issue => '  ' + issue.message).join('\n'));
      const updates = rows.filter(isOutdated);
      if (!updates.length) {
        if (rows.some(row => ['unknown', 'multiple'].includes(row.installed) || !row.wanted.length)) {
          console.log('Some dependencies could not be assessed against Wanted. No update performed.');
        } else success('No outdated dependencies detected');
        return;
      }
      console.log('The following ' + updates.length + (updates.length === 1 ? ' package will be updated:' : ' packages will be updated:'));
      const headings = ['Package', 'Current version', 'New version'];
      const cells = updates.map(row => [row.name, row.installed ?? row.current, row.wanted.join(', ')]);
      const widths = headings.map((heading, i) => Math.max(heading.length, ...cells.map(row => row[i].length)));
      for (const [index, row] of [headings, ...cells].entries()) {
        console.log(row.map((value, i) => {
          const display = index > 0 && i === 2 ? updates[index - 1].wanted.map(version => isMajorUpgrade(updates[index - 1], version) ? color(version, '38;2;255;165;0') : version).join(', ') : value;
          return display + ' '.repeat(widths[i] - value.length);
        }).join('  ').trimEnd());
      }
      console.log('');
      if (rows.some(row => ['unknown', 'multiple'].includes(row.installed) || !row.wanted.length)) {
        console.log('Some dependencies could not be assessed; npm may also update these.');
      }
      if (!await confirmUpdate()) {
        console.log('Update cancelled.');
        return;
      }
      await operation('Updating dependencies', () => runNpm(['update', ...updates.map(row => row.name), '--workspaces', '--include-workspace-root'], { cwd: root }));
      success('Dependency update completed.');
      return;
    }
    for (const [category, label] of [['Major', 'Major updates'], ['Pre-1.0', 'Potentially breaking pre-1.0 updates'], ['Minor', 'Minor updates'], ['Patch', 'Patch updates'], ['Other', 'Other updates']]) {
      const group = rows.filter(row => row.category === category);
      if (!group.length) continue;
      console.log(label + ' (' + group.length + ')');
      const headings = ['Package', 'Declared', 'Installed', 'Wanted', 'Latest', 'Update?'];
      const cells = group.map(row => [row.name, row.declared ?? '—', row.installed ?? row.current, row.wanted.join(', ') || '—', row.latest, blocked.has(row.name) ? 'Blocked' : row.installed === 'multiple' || !row.wanted.length ? 'Unknown' : isOutdated(row) ? 'Yes' : 'No']);
      const widths = headings.map((heading, i) => Math.max(heading.length, ...cells.map(row => row[i].length)));
      const line = (row: string[], dependency?: {name:string; installed:string; current:string; latest:string; wanted:string[]}) => row.map((value, i) => {
        let code: string | number | undefined;
        if (dependency && !blocked.has(dependency.name) && isOutdated(dependency) && [0, 2, 3].includes(i)) code = 33;
        if (dependency && hasNewMajor(dependency) && i === 4) code = '38;2;255;165;0';
        const display = dependency && i === 3 ? dependency.wanted.length ? dependency.wanted.map(version => color(version, isMajorUpgrade(dependency, version) ? '38;2;255;165;0' : code ?? 39)).join(', ') : value : code ? color(value, code) : value;
        return display + ' '.repeat(widths[i] - value.length);
      }).join('  ').trimEnd();
      console.log(line(headings));
      for (const [index, row] of cells.entries()) {
        console.log(line(row, group[index]));
      }
      console.log('');
    }
    const outdatedCount = rows.filter(row => !blocked.has(row.name) && isOutdated(row)).length;
    if (outdatedCount) console.log(outdatedCount === 1 ? '1 outdated dependency' : outdatedCount + ' outdated dependencies');
    else if (!conflicts.length) success('No outdated dependencies detected');
    if (conflicts.length) {
      console.log('Blocked dependencies:');
      for (const issue of conflicts) console.log('  ' + issue.message);
      console.log('Resolve dependency conflicts before running npm run deps:update.');
    }
    const newMajorCount = rows.filter(hasNewMajor).length;
    if (newMajorCount) console.log(newMajorCount === 1 ? '1 dependency with a new major version available' : newMajorCount + ' dependencies with new major versions available');
    else success('No new major versions available');
    if (rows.some(row => ['unknown', 'multiple'].includes(row.installed) || !row.wanted.length)) {
      console.log('Some dependencies could not be assessed against Wanted.');
    }
    if (outdatedCount && !conflicts.length) {
      console.log('\nRun npm run deps:update to update dependencies marked Yes in the Update? column.');
    }
    return;
  }
  if (command === 'deps' && rest[0] === 'validate') {
    const { values } = options(rest.slice(1), ['--project']);
    const root = project(values['--project']);
    const { validateProjectDependencyReport } = await loadRuntime(root, 'project/dependencies');
    const result = await spinningOperation('Checking project dependencies', () => validateProjectDependencyReport(root));
    const grey = (value: string) => process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' ? '\x1b[90m' + value + '\x1b[0m' : value;
    for (const [label, issues] of [['Missing', result.missing], ['Unused', result.unused]]) {
      const warnings = label === 'Missing' ? result.warnings : [];
      console.log(label + ' dependencies' + (issues.length || warnings.length ? ' (' + issues.length + ')' : ''));
      if (!issues.length && !warnings.length) console.log('No ' + label.toLowerCase() + ' dependencies');
      for (const issue of issues) {
        console.log('  ' + issue.name);
        for (const location of issue.locations) console.log('    ' + location);
      }
      for (const warning of warnings) {
        console.log(grey('  ' + warning.name));
        for (const location of warning.locations) console.log(grey('    ' + location + ' (warning)'));
      }
      console.log('');
    }
    if (result.versionWarnings?.length) {
      console.log(grey('Inconsistent version declarations (' + result.versionWarnings.length + ') (warning)'));
      for (const warning of result.versionWarnings) {
        console.log(grey('  ' + warning.name));
        console.log(grey('    Project root: ' + warning.rootRange));
        for (const declaration of warning.declarations) console.log(grey('    ' + declaration.workspace + ': ' + declaration.range));
      }
      console.log('');
    }
    if (result.nodeModulesWarnings?.length) {
      console.log(grey('Application-level node_modules (' + result.nodeModulesWarnings.length + ') (warning)'));
      for (const warning of result.nodeModulesWarnings) {
        console.log(grey('  ' + warning.workspace));
        for (const name of warning.packages) console.log(grey('    ' + name));
      }
      console.log('');
    }
    if (result.validationError) console.error('Dependency validation: ' + result.validationError);
    for (const issue of result.rangeConflicts ?? []) console.error('Dependency range conflict: ' + issue.message);
    const count = result.missing.length + result.unused.length + Number(!!result.validationError) + (result.rangeConflicts?.length ?? 0);
    if (count) throw new Error('✗ ' + count + ' dependency errors detected');
    success('No dependency errors detected');
    return;
  }
  if (command === 'compose') {
    const { values, positional } = options(rest, ['--project', '--profile'], [], null);
    if (positional.length > 1 || (positional.length && values['--profile'])) throw new Error('Supply either a profile name or --profile profiles/<name>.json, not both.');
    const namedProfile = positional.length > 0 || values['--profile'] !== undefined;
    const root = project(values['--project']);
    if (!namedProfile) {
      const { compose } = await loadRuntime(root, 'composition');
      await operation('Composing project', () => compose(root));
      success('Composition successful.');
      return;
    }
    const suppliedPath = values['--profile']?.replaceAll('\\', '/');
    const invalidPath = () => new Error('Invalid Project Profile path. Use profiles/<name>.json directly inside the project\'s top-level profiles folder; nested folders and other paths are not allowed.');
    if (suppliedPath && !/^\/?profiles\/[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(suppliedPath)) throw invalidPath();
    const name = suppliedPath ? path.posix.basename(suppliedPath, '.json') : positional[0];
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error('Invalid Project Profile name.');
    const profile = `profiles/${name}.json`;
    const file = path.join(root, profile);
    if (!existsSync(file)) throw new Error('Unknown Project Profile: ' + name);
    if (realpathSync(file) !== path.join(realpathSync(root), profile)) throw invalidPath();
    const config = JSON.parse(readFileSync(file, 'utf8'));
    if (!config || typeof config !== 'object' || typeof config.authenticatingApplication !== 'string' ||
        !Array.isArray(config.applications)) throw new Error('Invalid Project Profile: ' + name);
    const activeFile = path.join(root, 'voyzu.project.json');
    if (Object.hasOwn(config, 'voyzu')) throw new Error('Project profiles must not declare voyzu settings; use voyzu.project.json.');
    const previous = readFileSync(activeFile, 'utf8');
    const settings = frameworkSettings(JSON.parse(previous));
    const temporary = activeFile + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify({ ...config, voyzu: settings, meta: { sourceProfile: profile, timeCreated: new Date().toISOString() } }, null, 2) + '\n');
    renameSync(temporary, activeFile);
    try {
      const { compose } = await loadRuntime(root, 'composition');
      await operation('Applying profile ' + name + ' and composing project', () => compose(root));
      success('Profile applied successfully.');
      return;
    }
    catch (error) {
      // Profile application is atomic w.r.t. the active project configuration.
      writeFileSync(activeFile, previous);
      throw error;
    }
  }
  if (command === 'replace-assets') {
    const { positional } = options(rest, [], [], null);
    if (positional.length > 1) throw new Error('Usage: voyzu replace-assets [application-identifier]');
    const root = project();
    const app = positional.length ? await resolveApplication(root, positional[0]) : undefined;
    const { replaceApplicationAssets } = await loadRuntime(root, 'lifecycle/replace-assets');
    await operation(app ? 'Replacing public assets for ' + app.name : 'Replacing public assets for all enabled applications', () => replaceApplicationAssets(root, app?.name));
    success(app ? 'Public assets replaced: ' + app.name : 'Public assets replaced.');
    return;
  }
  if (['install', 'uninstall', 'list-apps'].includes(command)) {
    const action = command === 'list-apps' ? 'list' : command;
    const tail = rest;
    if (action === 'install' && !tail.length) {
      const root = project();
      await validateInstallation(root);
      await runNpm(['install', '--foreground-scripts'], { cwd: root });
      const { installApplications } = await loadRuntime(root, 'lifecycle/install');
      await operation('Installing all applications and composing project', () => installApplications(root, { runNpm }));
      success('All applications installed.');
      return;
    }
    const { values, positional } = options(tail, action === 'list' ? ['--project'] : [], action === 'uninstall' ? ['--purge'] : [], action === 'list' ? 0 : 1);
    const root = project(values['--project']);
    const runtime = await loadRuntime(root, action === 'list' ? 'lifecycle/applications' : 'lifecycle/' + action);
    if (action === 'list') {
      const applications: Record<string, unknown>[] = runtime.listApplications(root);
      const headings = ['name', 'source', 'voyzu.project', 'No. profiles'];
      const rows = applications.map(app => headings.map(heading => String(app[heading])));
      const widths = headings.map((heading, index) => Math.max(heading.length, ...rows.map(row => row[index].length)));
      const border = (left: string, middle: string, right: string) => left + widths.map(width => '─'.repeat(width + 2)).join(middle) + right;
      const row = (cells: string[]) => '│ ' + cells.map((cell, index) => cell.padEnd(widths[index])).join(' │ ') + ' │';
      console.log(border('┌', '┬', '┐'));
      console.log(row(headings));
      console.log(border('├', '┼', '┤'));
      for (const cells of rows) console.log(row(cells));
      console.log(border('└', '┴', '┘'));
      return;
    }
    const app = await resolveApplication(root, positional[0]);
    if (action === 'install') {
      await operation('Installing ' + app.name, () => runtime.installApplication(root, app.name, { runNpm }));
      success('Application installed: ' + app.name);
    } else {
      const purge = !!values['--purge'];
      await operation((purge ? 'Permanently removing ' : 'Uninstalling ') + app.name, () => runtime.uninstallApplication(root, app.name, { purge }));
      success((purge ? 'Application permanently removed: ' : 'Application uninstalled: ') + app.name);
    }
    return;
  }
  if (command === 'compile-model') {
    const flags = ['csnOnly', 'sqlOnly', 'tsOnly', 'typeboxOnly', 'flowOnly'];
    const { values, positional } = options(rest, [], [...flags.map(flag => '--' + flag), '--sap-compatible'], 1);
    const root = project();
    const { tsImport } = await import('tsx/esm/api');
    const { compile } = await tsImport('@voyzu/simple-cdl-parser', { parentURL: pathToFileURL(path.join(root, 'package.json')).href, tsconfig: path.join(root, 'tsconfig.json') });
    const result = await operation('Compiling data models', () => compile(path.resolve(positional[0]), {
      output: 'disk',
      ...Object.fromEntries(flags.filter(flag => values['--' + flag]).map(flag => [flag, true])),
      sql: { sapCompatibility: !!values['--sap-compatible'] },
    }));
    success(`Compiled ${Object.keys(result.files).length} source model(s).`);
    return;
  }
  throw new Error(`Unknown command.\n${help}`);
}

// npm may launch through a link; compare actual files rather than their URL spelling.
export function launch() {
  const [command, ...args] = process.argv.slice(2);
  Promise.resolve().then(() => main(command ? [command, ...configureLogging(command, args)] : []))
    .catch(error => { const message = error.message;
      console.error(process.stderr.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb' ? '\x1b[31m' + message + '\x1b[0m' : message);
      process.exitCode = 1; });
}
