#!/usr/bin/env node
// Builds the publishable npm package of the CLI into
// release/npm: the internal @zest/* packages bundled with esbuild, every
// third-party package left external and listed as a dependency with the
// range the workspace declares. Run `pnpm build` first (it bundles dist/).
//
//   node scripts/release/bundle.mjs [--out <dir>]
import { builtinModules } from 'node:module';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const out = path.resolve(root, outIndex >= 0 ? args[outIndex + 1] : 'release/npm');

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const cli = await readJson(path.join(root, 'apps/cli/package.json'));

// Third-party dependencies as the workspace declares them; one range per package.
const declared = new Map();
const manifests = [path.join(root, 'apps/cli/package.json')];
for (const name of await readdir(path.join(root, 'packages'))) manifests.push(path.join(root, 'packages', name, 'package.json'));
for (const file of manifests) {
  const pkg = await readJson(file);
  for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
    if (dep.startsWith('@zest/')) continue;
    const seen = declared.get(dep);
    if (seen && seen.range !== range) {
      throw new Error(`${dep} is declared as ${seen.range} in ${seen.file} and ${range} in ${path.relative(root, file)}; use one range.`);
    }
    declared.set(dep, { range, file: path.relative(root, file) });
  }
}

// Some built-ins (node:sea, node:test, node:sqlite) exist only with the node:
// prefix, and older Node lines leave them out of builtinModules.
const isBuiltin = (spec) => spec.startsWith('node:') || builtinModules.includes(spec);
const packageOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: { bin: 'apps/cli/dist/bin.js' },
  outdir: path.join(out, 'dist'),
  bundle: true,
  // Code splitting keeps lazily loaded parts lazy: the interactive interface
  // (React, Ink) and the browser load only when used.
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22.13',
  external: [...declared.keys()].flatMap((d) => [d, `${d}/*`]),
  define: { __ZEST_MANIFEST__: JSON.stringify({ name: cli.name, version: cli.version }) },
  chunkNames: 'chunks/[name]-[hash]',
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
});

// Only Zest's own code is bundled: third-party code inside the bundle would need its notices shipped too.
const bundledThirdParty = Object.keys(result.metafile.inputs).filter((f) => /(^|[\\/])node_modules[\\/]/.test(f));
if (bundledThirdParty.length) throw new Error(`The npm bundle contains third-party code (${bundledThirdParty.slice(0, 3).join(', ')}…); declare those packages as dependencies.`);

// The externals the bundle imports must be declared, and only those are listed.
const used = new Set();
for (const output of Object.values(result.metafile.outputs)) {
  for (const imp of output.imports) {
    if (!imp.external || isBuiltin(imp.path)) continue;
    used.add(packageOf(imp.path));
  }
}
const missing = [...used].filter((d) => !declared.has(d));
if (missing.length) throw new Error(`The bundle imports undeclared packages: ${missing.join(', ')}.`);
const dependencies = Object.fromEntries([...used].sort().map((d) => [d, declared.get(d).range]));

const manifest = {
  name: cli.name,
  version: cli.version,
  description: cli.description,
  type: 'module',
  license: cli.license,
  author: cli.author,
  homepage: cli.homepage,
  repository: { type: 'git', url: cli.repository.url },
  bugs: cli.bugs,
  keywords: cli.keywords,
  bin: { zest: 'dist/bin.js' },
  files: ['dist', 'NOTICE'],
  engines: cli.engines,
  dependencies,
};
await writeFile(path.join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
await copyFile(path.join(root, 'README.md'), path.join(out, 'README.md'));
await copyFile(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));
await copyFile(path.join(root, 'NOTICE'), path.join(out, 'NOTICE'));

const size = Object.entries(result.metafile.outputs).reduce((n, [, o]) => n + o.bytes, 0);
console.log(`${manifest.name}@${manifest.version} → ${path.relative(root, out)} (${Object.keys(result.metafile.outputs).length} files, ${(size / 1024).toFixed(0)} KiB)`);
console.log(`dependencies: ${Object.keys(dependencies).join(', ')}`);
