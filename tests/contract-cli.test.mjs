import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { temporaryDirectory } from './test-helpers.mjs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');

function fixture(t) {
  const root=temporaryDirectory(t);
  const moduleDir=path.join(root,'libraries','runtime');
  mkdirSync(moduleDir,{recursive:true});
  mkdirSync(path.join(root,'profiles'),{recursive:true});
  mkdirSync(path.join(root,'applications','catalog'),{recursive:true});
  writeFileSync(path.join(root,'applications','catalog','package.json'),JSON.stringify({name:'@example/catalog'}));
  writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'test-project',type:'module'}));
  writeFileSync(path.join(root,'tsconfig.json'),JSON.stringify({compilerOptions:{paths:{'@voyzu/runtime/lifecycle/scripts':['./libraries/runtime/commands.ts'],'@voyzu/runtime/lifecycle/replace-assets':['./libraries/runtime/commands.ts'],'@voyzu/runtime/composition':['./libraries/runtime/commands.ts']}}}));
  writeFileSync(path.join(moduleDir,'commands.ts'),`
import fs from 'node:fs';
import path from 'node:path';
export async function listApplicationScripts(root: string,name: string) {
  fs.writeFileSync(path.join(root,'listed.json'),JSON.stringify({name}));
  return ['seed-products','test-task'];
}
export async function runApplicationScript(root: string,name: string,script: string,args: string[]) {
  fs.writeFileSync(path.join(root,'script.json'),JSON.stringify({name,script,args}));
}
export async function replaceApplicationAssets(root: string,name?: string) {
  fs.writeFileSync(path.join(root,'assets.json'),JSON.stringify({name}));
}
export async function compose(root: string) {
  if (fs.existsSync(path.join(root, 'fail-compose'))) throw new Error('Fixture composition failed');
  const source=fs.readFileSync(path.join(root,'voyzu.project.json'),'utf8');
  fs.writeFileSync(path.join(root,'composed.json'),source);
}
`);
  const base={authenticatingApplication:'@example/auth',applications:[{entry:'./applications/auth/application.ts'}]};
  writeFileSync(path.join(root,'voyzu.project.json'),JSON.stringify({...base, voyzu: {frameworkLibraries:['runtime'], future:true}}));
  writeFileSync(path.join(root,'profiles','internalDev.json'),JSON.stringify({...base,applications:[...base.applications,{entry:'./applications/catalog/application.ts'}]}));
  return root;
}
function run(root,...args) {
  return spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',timeout:30000});
}

test('script CLI lists declared script names without executing', t => {
  const root=fixture(t);
    const result=run(root,'list-scripts','catalog');
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/seed-products/);
    assert.equal(existsSync(path.join(root,'script.json')),false);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root,'listed.json'),'utf8')),{name:'@example/catalog'});
});

test('CLI forwards only tokens after -- to the script context', t => {
  const root=fixture(t);
    const result=run(root,'run-script','@example/catalog','seed-products','--','--force','verbose');
    assert.equal(result.status,0,result.stderr);
    const data=JSON.parse(readFileSync(path.join(root,'script.json'),'utf8'));
    assert.deepEqual(data,{name:'@example/catalog',script:'seed-products',args:['--force','verbose']});
});

test('create-app rejects the removed --name option', t => {
  const result = run(fixture(t), 'create-app', 'catalog', '--name', '@example/catalog');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown option: --name/);
});

test('named profile composition loads and activates the requested Project Profile', t => {
  const root=fixture(t);
    const result=run(root,'compose','internalDev');
    assert.equal(result.status,0,result.stderr);
    const config=JSON.parse(readFileSync(path.join(root,'voyzu.project.json'),'utf8'));
    assert.deepEqual(config.applications, [
      { entry: './applications/auth/application.ts' },
      { entry: './applications/catalog/application.ts' },
    ]);
    assert.deepEqual(config.voyzu, {frameworkLibraries:['runtime'], future:true});
  assert.equal(config.meta.sourceProfile,'profiles/internalDev.json');
    assert.equal(new Date(config.meta.timeCreated).toISOString(),config.meta.timeCreated);
    assert.equal(config.composedFromProfile,undefined);
    assert.equal(JSON.parse(readFileSync(path.join(root,'profiles','internalDev.json'),'utf8')).meta,undefined);
    assert.deepEqual(config,JSON.parse(readFileSync(path.join(root,'composed.json'),'utf8')));
});

test('profile composition requires an existing active configuration', t => {
  const root = fixture(t);
  const file = path.join(root, 'voyzu.project.json');
  rmSync(file);
  for (const [cwd, args] of [
    [path.join(root, 'applications', 'catalog'), ['compose', 'internalDev']],
    [path.dirname(root), ['compose', '--profile', 'profiles/internalDev.json', '--project', root]],
    [root, ['compose']],
  ]) {
    const result = run(cwd, ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No voyzu.project.json found/);
    assert.equal(existsSync(file), false);
  }
});

test('profiles cannot override framework settings', t => {
  const root = fixture(t);
  const active = path.join(root, 'voyzu.project.json');
  const before = readFileSync(active, 'utf8');
  const file = path.join(root, 'profiles/internalDev.json');
  const profile = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...profile, voyzu: { frameworkLibraries: ['other'] } }));
  const result = run(root, 'compose', 'internalDev');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /profiles must not declare voyzu settings/);
  assert.equal(readFileSync(active, 'utf8'), before);
});

test('unknown Project Profile is rejected without overwriting current configuration', t => {
  const root=fixture(t);
    const before=readFileSync(path.join(root,'voyzu.project.json'),'utf8');
    const result=run(root,'compose','missingProfile');
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/Unknown Project Profile/);
    assert.equal(readFileSync(path.join(root,'voyzu.project.json'),'utf8'),before);
});


test('failed profile composition restores the previous configuration', t => {
  const root = fixture(t);
  const before = readFileSync(path.join(root, 'voyzu.project.json'), 'utf8');
  writeFileSync(path.join(root, 'fail-compose'), '');
  const result = run(root, 'compose', 'internalDev', '--project', root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Fixture composition failed/);
  assert.equal(readFileSync(path.join(root, 'voyzu.project.json'), 'utf8'), before);
});

test('explicit profile path works and plain compose preserves metadata', t => {
  const root = fixture(t);
  const started = Date.now();
  const result = run(root, 'compose', '--profile', 'profiles/internalDev.json');
  assert.equal(result.status, 0, result.stderr);
  const file = path.join(root, 'voyzu.project.json');
  const before = readFileSync(file, 'utf8');
  const { meta } = JSON.parse(before);
  assert.equal(meta.sourceProfile, 'profiles/internalDev.json');
  assert.ok(Date.parse(meta.timeCreated) >= started);
  assert.ok(Date.parse(meta.timeCreated) <= Date.now());
  const plain = run(path.join(root, 'applications', 'catalog'), 'compose');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('invalid profile arguments leave active configuration untouched', t => {
  const root = fixture(t);
  const file = path.join(root, 'voyzu.project.json');
  const before = readFileSync(file, 'utf8');
  for (const args of [
    ['--profile', '../internalDev.json'],
    ['--profile', 'profiles/nested/internalDev.json'],
    ['internalDev', '--profile', 'profiles/internalDev.json'],
    ['internalDev', 'other'],
  ]) {
    const result = run(root, 'compose', ...args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(readFileSync(file, 'utf8'), before);
  }
});

test('invalid profile contents do not replace active configuration', t => {
  const root = fixture(t);
  const file = path.join(root, 'voyzu.project.json');
  const before = readFileSync(file, 'utf8');
  writeFileSync(path.join(root, 'profiles', 'invalid.json'), '{}');
  const result = run(root, 'compose', 'invalid');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid Project Profile/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('replace-assets accepts no identifier, folder name or package name', t => {
  const root = fixture(t);
  const config = readFileSync(path.join(root,'voyzu.project.json'),'utf8');
  for (const args of [[], ['catalog'], ['@example/catalog']]) {
    const result = run(root,'replace-assets',...args);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root,'assets.json'),'utf8')), args.length ? {name:'@example/catalog'} : {});
  }
  assert.equal(readFileSync(path.join(root,'voyzu.project.json'),'utf8'),config);
  assert.equal(existsSync(path.join(root,'composed.json')),false);
  const invalid = run(root,'replace-assets','catalog','other');
  assert.notEqual(invalid.status,0);
  assert.match(invalid.stderr,/Usage: voyzu replace-assets/);
});
