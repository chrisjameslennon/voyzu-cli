import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDependencyListStatus } from '../src/dependency-status.ts';

test('dependency list statuses have valid ANSI colours for both Runtime versions', () => {
  for (const status of ['Later major version available', 'Later version available', 'New version available']) {
    assert.equal(formatDependencyListStatus(status, true), '\x1b[38;2;255;165;0m' + status + '\x1b[0m');
  }
  assert.equal(formatDependencyListStatus('Up to date', true), '\x1b[32mUp to date\x1b[0m');
  assert.equal(formatDependencyListStatus('Out of date', true), '\x1b[33mOut of date\x1b[0m');
});

test('unknown statuses and colour-disabled output are plain text', () => {
  for (const status of ['Later prerelease available', 'constructor', '__proto__']) {
    assert.equal(formatDependencyListStatus(status, true), status);
  }
  assert.equal(formatDependencyListStatus('Later major version available', false), 'Later major version available');
});
