#!/usr/bin/env node
import updateNotifier from 'update-notifier';
import pkg from '../package.json' with { type: 'json' };
import { register } from 'tsx/esm/api';

// Local CLI installations are commonly invoked via npx.
try {
  updateNotifier({ pkg, shouldNotifyInNpmScript: true }).notify();
} catch {
  // An unavailable update check must not prevent CLI commands.
}

register({ tsconfig: false });
const { launch } = await import('./cli.ts');
launch();
