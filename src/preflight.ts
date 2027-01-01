import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';

export async function validateInstallation(root: string, directories?: string[]) {
  const { validateInstallation: validate } = await import(pathToFileURL(path.join(root, 'libraries/runtime/src/lifecycle/preflight.ts')).href);
  if (!directories) {
    const config: {applications: {omit?:boolean;entry:string}[]} = JSON.parse(await readFile(path.join(root, 'voyzu.project.json'), 'utf8'));
    directories = config.applications.filter(app => app.omit !== true).map(app => path.dirname(path.resolve(root, app.entry)));
  }
  validate(root, directories);
}
