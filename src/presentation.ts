import { progressWrite } from './logging.ts';

export function success(message: string) {
  const value = '✓ ' + message;
  const useColor = process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
  console.log(useColor ? '\x1b[32m' + value + '\x1b[0m' : value);
}

// Time quiet operations without interfering with npm's own progress display.
export async function timedOperation<T>(message: string, operation: () => T | Promise<T>) {
  const started = Date.now();
  const interactive = process.stderr.isTTY && process.env.TERM !== 'dumb' && !process.env.CI;
  const elapsed = () => ((Date.now() - started) / 1000).toFixed(1) + 's';
  if (interactive) progressWrite(message + ' ...');
  else console.log(message + ' ...');
  const timer = interactive ? setInterval(() => {
    progressWrite('\r' + message + ' ... (' + elapsed() + ')\x1b[K');
  }, 1000) : undefined;
  try {
    const result = await operation();
    return result;
  } finally {
    clearInterval(timer);
    if (interactive) progressWrite('\r\x1b[K');
    if (interactive || Date.now() - started >= 2000) console.log(message + ' (' + elapsed() + ')');
  }
}

// Operations that emit their own output must not have a competing animation.
export async function operation<T>(message: string, action: () => T | Promise<T>) {
  const started = Date.now();
  console.log(message + ' ...');
  const result = await action();
  if (Date.now() - started >= 2000) console.log(message + ' completed (' + ((Date.now() - started) / 1000).toFixed(1) + 's)');
  return result;
}

export async function spinningOperation<T>(message: string, action: () => T | Promise<T>) {
  const started = Date.now();
  const interactive = process.stderr.isTTY && process.env.TERM !== 'dumb' && !process.env.CI;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const elapsed = () => ((Date.now() - started) / 1000).toFixed(1) + 's';
  let frame = 0;
  const render = () => {
    const symbol = frames[frame++ % frames.length];
    const spinner = process.env.NO_COLOR === undefined ? '\x1b[38;2;255;165;0m' + symbol + '\x1b[0m' : symbol;
    progressWrite('\r' + spinner + ' ' + message + ' ... (' + elapsed() + ')\x1b[K');
  };
  if (interactive) render();
  else console.log(message + ' ...');
  const timer = interactive ? setInterval(render, 100) : undefined;
  try {
    return await action();
  } finally {
    clearInterval(timer);
    if (interactive) progressWrite('\r\x1b[K');
    console.log(message + ' (' + elapsed() + ')');
  }
}
