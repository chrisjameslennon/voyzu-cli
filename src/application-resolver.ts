import { discoverApplications } from './application-discovery.ts';

/** Resolve an exact package name or direct application folder name. */
export async function resolveApplication(root: string, identifier: string) {
  const matches = (await discoverApplications(root)).filter(app => app.name === identifier || app.folder === identifier);
  if (matches.length > 1) throw new Error(`Ambiguous application identifier "${identifier}": ${matches.map(app => `${app.name} (applications/${app.folder})`).join(', ')}.`);
  if (!matches.length) throw new Error(`Unknown application identifier "${identifier}". Supply an exact package name or folder name under applications/.`);
  return matches[0];
}
