const statusColors = new Map([
  ['Up to date', '32'],
  ['Out of date', '33'],
  ['Later major version available', '38;2;255;165;0'],
  ['Later version available', '38;2;255;165;0'],
  // The installed CLI and the project Runtime may be updated independently.
  ['New version available', '38;2;255;165;0'],
  ['Blocked', '31'],
  ['Not installed', '31'],
  ['Unknown', '90'],
]);

export function formatDependencyListStatus(value: string, useColor: boolean): string {
  const code = statusColors.get(value);
  // Never emit an invalid ANSI escape sequence for an unfamiliar Runtime status.
  return useColor && code !== undefined ? '\x1b[' + code + 'm' + value + '\x1b[0m' : value;
}
