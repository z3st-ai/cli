#!/usr/bin/env node
// Builds a standalone `zest` executable for the current platform with Node's
// single executable applications, and an archive to publish:
//
//   release/sea/zest-<version>-<os>-<arch>/
//     zest(.exe)                 the Node runtime with the CLI bundled in
//     lib/node_modules/          packages that need their own files at run time
//     README.md, LICENSE, NOTICE
//     THIRD_PARTY_LICENSES.txt   every bundled package's license, and Node.js's
//   release/sea/zest-<version>-<os>-<arch>.tar.gz   (.zip on Windows)
//
// Everything is bundled into one ESM file except the SIDECAR packages:
// playwright-core reads its package.json, browsers.json and a wasm codec from
// disk, and @napi-rs/keyring is a native addon. Those are installed into
// lib/node_modules and loaded through module.createRequire, which a single
// executable application may use to load modules from disk.
//
// Run it with Node 26 or later (`--build-sea` and an ESM main), after
// `pnpm build`. The executable embeds the Node that runs this script.
//
//   node scripts/release/sea.mjs [--out <dir>] [--skip-archive]
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bundledPackageDirs, nodeLicense, noticesFile } from './licenses.mjs';
import { mustRun } from './run.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : fallback);
const out = path.resolve(root, option('--out', 'release/sea'));

const major = Number(process.versions.node.split('.')[0]);
if (major < 26) {
  console.error(`Node ${process.versions.node}: building the executable needs Node 26 or later (--build-sea with an ESM main).`);
  process.exit(1);
}

const cli = JSON.parse(await readFile(path.join(root, 'apps/cli/package.json'), 'utf8'));
const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform] ?? process.platform;
const name = `zest-${cli.version}-${os}-${process.arch}`;
const dir = path.join(out, name);
const exe = path.join(dir, process.platform === 'win32' ? 'zest.exe' : 'zest');
const work = path.join(out, 'work');

/** Packages loaded from lib/node_modules, resolved from the workspace package that depends on each. */
const SIDECAR = [
  { pkg: 'playwright-core', from: 'packages/renderer' },
  { pkg: '@napi-rs/keyring', from: 'packages/config' },
];
for (const s of SIDECAR) {
  const req = createRequire(path.join(root, s.from, 'package.json'));
  s.version = JSON.parse(await readFile(req.resolve(`${s.pkg}/package.json`), 'utf8')).version;
  // The names the module exports, so the shim can re-export them for `import { X } from …`.
  s.exports = Object.keys(req(s.pkg)).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== 'default');
}

/** A stand-in module that loads the real package from lib/node_modules next to the executable. */
function shim(s) {
  return `import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { isSea } from 'node:sea';
// The real path: package managers often launch the executable through a symlink (WinGet's Links folder, for example).
const base = path.dirname(realpathSync(isSea() ? process.execPath : fileURLToPath(import.meta.url)));
let mod;
try {
  mod = createRequire(path.join(base, 'lib', 'node_modules', 'index.cjs'))(${JSON.stringify(s.pkg)});
} catch (error) {
  throw new Error('${s.pkg} could not be loaded from ' + path.join(base, 'lib', 'node_modules') + ': the lib folder next to the zest executable is missing or incomplete; reinstall Zest. (' + (error && error.message) + ')');
}
export default mod;
${s.exports.map((k) => `export const ${k} = mod.${k};`).join('\n')}
`;
}

const sidecarPlugin = {
  name: 'zest-sidecar',
  setup(b) {
    for (const s of SIDECAR) {
      const filter = new RegExp(`^${s.pkg.replace(/[/.]/g, (c) => `\\${c}`)}$`);
      b.onResolve({ filter }, () => ({ path: s.pkg, namespace: 'zest-sidecar' }));
    }
    b.onLoad({ filter: /.*/, namespace: 'zest-sidecar' }, (a) => ({ contents: shim(SIDECAR.find((s) => s.pkg === a.path)), loader: 'js', resolveDir: root }));
    // Ink imports React DevTools only when DEV=true; the executable does not ship it.
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'zest-empty' }));
    b.onLoad({ filter: /.*/, namespace: 'zest-empty' }, () => ({ contents: 'export default {};', loader: 'js' }));
  },
};

await rm(dir, { recursive: true, force: true });
await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });
await mkdir(dir, { recursive: true });

const main = path.join(work, 'zest.mjs');
const result = await build({
  absWorkingDir: root,
  entryPoints: ['apps/cli/dist/bin.js'],
  outfile: main,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: `node${major}`,
  plugins: [sidecarPlugin],
  define: { __ZEST_MANIFEST__: JSON.stringify({ name: cli.name, version: cli.version }) },
  // CommonJS dependencies inside an ESM bundle expect require, __filename and __dirname.
  banner: {
    js: [
      "import { createRequire as __zestCreateRequire } from 'node:module';",
      "import { fileURLToPath as __zestFileURLToPath } from 'node:url';",
      "import { dirname as __zestDirname } from 'node:path';",
      'const require = __zestCreateRequire(import.meta.url);',
      'const __filename = __zestFileURLToPath(import.meta.url);',
      'const __dirname = __zestDirname(__filename);',
    ].join('\n'),
  },
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
});
const bytes = Object.values(result.metafile.outputs)[0].bytes;

// The executable redistributes the bundled packages and the Node.js runtime: their notices go with it.
const node = await nodeLicense();
if (!node) {
  console.error(`No LICENSE file next to ${process.execPath}. Build with an official Node.js distribution, whose license must ship with the executable.`);
  process.exit(1);
}
const packageDirs = bundledPackageDirs(root, result.metafile);
const notices = await noticesFile({
  title: `Third-party software in the Zest ${cli.version} executable. Zest itself is licensed under the Apache License 2.0 (LICENSE). The packages in lib/node_modules carry their own license files.`,
  packageDirs,
  extra: [{ name: `Node.js ${process.versions.node} (the runtime embedded in the executable)`, text: node }],
});

const config = path.join(work, 'sea-config.json');
await writeFile(config, JSON.stringify({ main, mainFormat: 'module', output: exe, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
mustRun(process.execPath, ['--build-sea', config]);
// macOS only runs signed code on Apple silicon; an ad-hoc signature replaces the one the build invalidated.
if (process.platform === 'darwin') mustRun('codesign', ['--sign', '-', '--force', exe]);

// The sidecar, at the versions the workspace resolved, for this platform (the keyring's native package is optional and per platform).
const lib = path.join(dir, 'lib');
await mkdir(lib, { recursive: true });
await writeFile(path.join(lib, 'package.json'), `${JSON.stringify({ private: true, description: 'Packages the zest executable loads from disk.' }, null, 2)}\n`);
mustRun('npm', ['install', '--prefix', lib, '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock', '--save-exact', ...SIDECAR.map((s) => `${s.pkg}@${s.version}`)], { cmd: true });
await copyFile(path.join(root, 'README.md'), path.join(dir, 'README.md'));
await copyFile(path.join(root, 'LICENSE'), path.join(dir, 'LICENSE'));
await copyFile(path.join(root, 'NOTICE'), path.join(dir, 'NOTICE'));
await writeFile(path.join(dir, 'THIRD_PARTY_LICENSES.txt'), notices);

let archive = null;
if (!flag('--skip-archive')) {
  if (process.platform === 'win32') {
    // Windows' own bsdtar (Windows 10 and later) writes zip archives with -a. Named by its full path: in Git Bash,
    // "tar" is GNU tar, which cannot write zip.
    archive = `${dir}.zip`;
    mustRun(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', archive, '-C', out, name]);
  } else {
    archive = `${dir}.tar.gz`;
    mustRun('tar', ['-c', '-z', '-f', archive, '-C', out, name]);
  }
}
await rm(work, { recursive: true, force: true });

console.log(`${name}: bundle ${(bytes / 1024 / 1024).toFixed(1)} MiB, Node ${process.versions.node}`);
console.log(`sidecar: ${SIDECAR.map((s) => `${s.pkg}@${s.version}`).join(', ')}; notices for ${packageDirs.length} bundled packages and Node.js`);
console.log(`executable: ${path.relative(root, exe)}${archive ? `\narchive: ${path.relative(root, archive)}` : ''}`);
