import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { detail, isVerbose, estimatePackages, directPackages, progressWrite } from './logging.ts';

// Invoke npm's JavaScript entry directly: no shell interpolation of paths/arguments.
function npmEntry() {
  if (process.env.npm_execpath && /npm-cli\.js$/.test(process.env.npm_execpath)) return process.env.npm_execpath;
  const directories = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const directory of directories.filter(Boolean)) {
    for (const candidate of [path.join(directory, 'node_modules/npm/bin/npm-cli.js'), path.join(directory, '../lib/node_modules/npm/bin/npm-cli.js'), path.join(directory, 'npm')]) {
      if (existsSync(candidate)) {
        const resolved = realpathSync(candidate);
        if (resolved.endsWith('npm-cli.js')) return resolved;
      }
    }
  }
  throw new Error('npm could not be located. Install Node.js with npm, or run through npm exec.');
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MAX_VISIBLE_PACKAGES = 8;
const PACKAGES_PER_ROW = 4;
const DETAIL_LENGTH = 76;
const BAR_LENGTH = 30;

function formatElapsed(start: number, now = Date.now()) {
  return ((now - start) / 1000).toFixed(1) + 's';
}

function color(value: string, code: number | string) {
  if (process.env.NO_COLOR !== undefined) return value;
  return '\x1b[' + code + 'm' + value + '\x1b[0m';
}

// Keep terminal rendering separate from npm progress tracking.
function createProgressDisplay() {
  let previous: string[] = [];
  let cursorHidden = false;

  function restore() {
    if (cursorHidden) progressWrite('\x1b[?25h');
    cursorHidden = false;
    process.removeListener('exit', restore);
  }

  function clear() {
    if (previous.length) progressWrite('\x1b[' + previous.length + 'A\r\x1b[J');
    previous = [];
  }

  function render(lines: string[], finished: boolean) {
    if (!cursorHidden) {
      progressWrite('\x1b[?25l');
      cursorHidden = true;
      process.once('exit', restore);
    }

    // Update only changed rows to avoid flicker during animation.
    let update = previous.length ? '\x1b[' + previous.length + 'A\r' : '';
    const rows = Math.max(previous.length, lines.length);
    for (let i = 0; i < rows; i++) {
      if (previous[i] !== lines[i]) update += '\r' + (lines[i] ?? '') + '\x1b[K';
      update += '\r\n';
    }
    if (rows > lines.length) update += '\x1b[' + (rows - lines.length) + 'A\r';
    progressWrite(update);
    previous = finished ? [] : lines;
    if (finished) restore();
  }

  return { render, clear, restore };
}

export function runNpm(args: string[], { cwd = process.cwd(), capture = false, env = {} }: {cwd?:string; capture?:boolean; env?:NodeJS.ProcessEnv} = {}) {
  return new Promise<string>((resolve, reject) => {
    const started = Date.now();
    const installing = args[0] === 'install';
    const updating = args[0] === 'update';
    const total = installing ? estimatePackages(cwd) : undefined;
    const verboseArgs = [...args, installing ? '--loglevel=silly' : '--loglevel=verbose', '--timing'];
    if (updating) console.log('npm ' + verboseArgs.join(' '));
    const command = `[voyzu] npm ${verboseArgs.join(' ')} (cwd: ${cwd})`;
    if (updating) console.log(command);
    else detail(command);
    const child = spawn(process.execPath, [npmEntry(), ...verboseArgs], {
      cwd, env: { ...process.env, ...env }, stdio: [capture ? 'ignore' : 'inherit', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    let resolved = false;
    let reified = false;
    let latestLog = '';
    let lastReport = 0;
    let singlePendingName: string | undefined;
    let singlePendingSince = started;
    const completedPaths = new Set();
    const completedNames = new Set();
    const names = installing ? directPackages(cwd).flatMap(group => group.names) : [];
    const interactive = !!process.stderr.isTTY && process.env.TERM !== 'dumb' && !process.env.CI;
    const progress = installing && !isVerbose();
    const elapsed = () => formatElapsed(started);
    const display = createProgressDisplay();
    let frame = 0;

    function installMessage(finished: boolean) {
      const count = completedPaths.size;
      if (!resolved && !finished) return 'Resolving dependencies ...';
      const packages = total && count <= total && !finished
        ? count + ' of approximately ' + total
        : count + ' packages processed';
      return 'Installing dependencies ... ' + packages;
    }

    function activityMessage(pending: string[], now: number) {
      // Time spent as the last pending direct dependency, not download time.
      if (pending.length === 1) {
        const name = pending[0];
        if (singlePendingName !== name) {
          singlePendingName = name;
          singlePendingSince = now;
        }
        return 'Installing ' + name + ' (' + formatElapsed(singlePendingSince, now) + ')';
      }
      singlePendingName = undefined;
      if (pending.length > 1) return 'Installing ' + pending.length + ' direct dependencies';
      return reified ? 'Finalizing npm installation' : 'Finishing remaining npm work';
    }

    function report(force = false, finished = false) {
      if (!progress) return;
      const now = Date.now();
      if (!force && now - lastReport < (interactive ? 100 : 5000)) return;
      lastReport = now;
      const message = installMessage(finished) + ' (' + elapsed() + ')';
      if (!interactive) {
        console.log(message);
        return;
      }

      const lines = [];
      if (resolved || finished) {
        // Direct dependencies are a subset of the overall npm package count.
        const pending = names.filter(name => !completedNames.has(name));
        let status = 'Direct dependencies: ' + (names.length - pending.length) + ' of ' + names.length;
        if (finished && pending.length) status += '  Unchanged/unreported: ' + pending.length;
        lines.push(status);

        if (!finished) {
          const spinner = SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length];
          const shown = pending.slice(0, MAX_VISIBLE_PACKAGES);
          // Keep the package display at two rows throughout installation.
          for (let i = 0; i < MAX_VISIBLE_PACKAGES; i += PACKAGES_PER_ROW) {
            const labels = shown.slice(i, i + PACKAGES_PER_ROW).map(name => color(spinner, '38;2;255;165;0') + ' ' + name);
            if (i === PACKAGES_PER_ROW && pending.length > shown.length) {
              labels.push('… +' + (pending.length - shown.length));
            }
            lines.push(labels.join('  '));
          }
          lines.push(activityMessage(pending, now).slice(0, DETAIL_LENGTH));
          lines.push(color(latestLog.slice(0, DETAIL_LENGTH), 90));
        }

        // The lockfile count is an estimate; reserve 100% for successful exit.
        if (total || finished) {
          const ratio = finished ? 1 : Math.min(0.99, completedPaths.size / (total ?? 1));
          const filled = Math.floor(BAR_LENGTH * ratio);
          lines.push('[' + color('█'.repeat(filled), 32) + '░'.repeat(BAR_LENGTH - filled) + '] ' + Math.floor(ratio * 100) + '%');
        }
      }
      lines.push(message);
      display.render(lines, finished);
    }
    const line = (value: string, stderr: boolean) => {
      if (stderr) errors += value + '\n';
      if ((installing || updating) && value.trim()) latestLog = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
      const resolution = /npm timing idealTree Completed in (\d+)ms/.exec(value);
      if (resolution && installing) {
        resolved = true;
        display.clear();
        if (!isVerbose()) console.log('Resolving dependencies ... done (' + (Number(resolution[1]) / 1000).toFixed(1) + 's)');
      }
      if (/npm timing reify Completed in \d+ms/.test(value)) reified = true;
      const node = /npm timing reifyNode:(.+?) Completed in \d+ms/.exec(value);
      if (node && installing) {
        // npm reports physical package paths, including nested dependencies.
        const packagePath = node[1].replaceAll('\\', '/');
        completedPaths.add(packagePath);
        completedNames.add(packagePath.split('node_modules/').pop());
      }
      if (isVerbose()) {
        if (capture && !stderr) detail(value);
        else (stderr ? process.stderr : process.stdout).write(value + '\n');
      } else if ((!stderr && !capture) || (stderr && /^(npm (warn|error|ERR!|notice run)\b|(?!(npm |\s*$)))/i.test(value))) {
        display.clear();
        (stderr ? process.stderr : process.stdout).write(value + '\n');
      } else detail(value);
      if (resolution || node) report();
    };
    const readers: (() => void)[] = [];
    for (const [stream, stderr] of [[child.stdout, false], [child.stderr, true]] as const) {
      const decoder = new StringDecoder('utf8');
      let pending = '';
      const consume = (chunk: string) => {
        if (capture && !stderr) output += chunk;
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const value of lines) line(value, stderr);
      };
      stream.on('data', chunk => consume(decoder.write(chunk)));
      readers.push(() => { consume(decoder.end()); if (pending) line(pending, stderr); });
    }
    report(true);
    const timer = progress ? setInterval(() => report(), interactive ? 100 : 1000)
      : updating && !isVerbose() ? setInterval(() => {
        const message = 'Updating dependencies ... (' + elapsed() + ')' + (latestLog ? ' ' + latestLog.slice(0, DETAIL_LENGTH) : '');
        if (interactive) display.render([message], false);
        else console.log(message);
      }, interactive ? 1000 : 5000) : undefined;
    child.on('error', error => { clearInterval(timer); display.clear(); display.restore(); reject(error); });
    child.on('close', code => {
      clearInterval(timer);
      for (const finish of readers) finish();
      display.clear();
      if (code === 0 && installing && interactive) report(true, true);
      display.restore();
      const summary = `[voyzu] npm ${args[0]} finished in ${((Date.now() - started) / 1000).toFixed(2)}s (exit ${code})`;
      if (code === 0 && (installing || updating || isVerbose())) console.log(summary);
      else detail(summary);
      if (code === 0) resolve(output);
      else reject(new Error(isVerbose() ? errors.trim() || summary : summary + '\nRun with --verbose or --log for detailed diagnostics.'));
    });
  });
}
