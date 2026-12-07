#!/usr/bin/env node
// Enforces the package layering. ALLOWED below is the source of truth: a
// package may depend only on the packages listed for it (and @zest/core).
//
// Checks, for every workspace package:
//   1. each internal dependency (@zest/*) is an allowed edge;
//   2. the internal dependency graph has no cycle;
//   3. source files import @zest/* packages only if package.json declares them;
//   4. no source file reaches into another package with a relative path.
// Exits 1 and prints every violation if any check fails.

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Allowed internal edges. Every package may depend on @zest/core. */
const ALLOWED = {
  '@zest/core': [],
  '@zest/config': [],
  '@zest/providers': [],
  '@zest/workspace': [],
  '@zest/permissions': [],
  '@zest/sessions': [],
  '@zest/renderer': [],
  '@zest/vision': ['@zest/providers'],
  '@zest/design': ['@zest/providers', '@zest/workspace', '@zest/renderer', '@zest/vision', '@zest/permissions'],
  '@zest/tools': ['@zest/workspace', '@zest/permissions', '@zest/renderer', '@zest/design', '@zest/vision', '@zest/providers'],
  '@zest/agent': [
    '@zest/config',
    '@zest/providers',
    '@zest/tools',
    '@zest/permissions',
    '@zest/sessions',
    '@zest/design',
    '@zest/workspace',
  ],
  '@zest/mcp': ['@zest/tools', '@zest/design', '@zest/permissions', '@zest/providers', '@zest/workspace', '@zest/renderer', '@zest/vision'],
  '@zest/tui': ['@zest/agent', '@zest/providers', '@zest/permissions'],
  '@z3st-ai/cli': ['*'],
};

function listPackageDirs() {
  const dirs = [];
  for (const group of ['packages', 'apps']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      const dir = join(base, name);
      if (existsSync(join(dir, 'package.json'))) dirs.push(dir);
    }
  }
  return dirs;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;

const errors = [];
const packages = new Map();
for (const dir of listPackageDirs()) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }).filter(
    (d) => d.startsWith('@zest/') || d === '@z3st-ai/cli',
  );
  packages.set(pkg.name, { dir, deps });
}

for (const [name, { dir, deps }] of packages) {
  const allowed = ALLOWED[name];
  if (!allowed) {
    errors.push(`${name}: not listed in scripts/check-boundaries.mjs ALLOWED; add it with its permitted edges`);
    continue;
  }
  for (const dep of deps) {
    if (dep === '@zest/core' || allowed.includes('*')) continue;
    if (!allowed.includes(dep)) errors.push(`${name} -> ${dep}: edge not allowed (see ALLOWED in scripts/check-boundaries.mjs)`);
  }
  for (const file of [...walk(join(dir, 'src')), ...walk(join(dir, 'test'))]) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(root, file);
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      if (spec.startsWith('@zest/')) {
        const target = spec.split('/').slice(0, 2).join('/');
        if (target !== name && !deps.includes(target)) {
          errors.push(`${rel}: imports ${target}, which ${name}/package.json does not declare`);
        }
      } else if (spec.startsWith('.')) {
        const resolved = resolve(join(file, '..'), spec);
        // Tests may use the shared fixtures in <root>/tests/fixtures; sources may not.
        const isTest = file.startsWith(join(dir, 'test') + sep);
        if (isTest && resolved.startsWith(join(root, 'tests', 'fixtures') + sep)) continue;
        if (!resolved.startsWith(dir + sep) && resolved !== dir) {
          errors.push(`${rel}: relative import '${spec}' leaves the package; import the package by name`);
        }
      }
    }
  }
}

// Cycle detection over declared internal edges.
const state = new Map();
function visit(name, path) {
  if (state.get(name) === 'done') return;
  if (state.get(name) === 'active') {
    errors.push(`dependency cycle: ${[...path.slice(path.indexOf(name)), name].join(' -> ')}`);
    return;
  }
  state.set(name, 'active');
  for (const dep of packages.get(name)?.deps ?? []) if (packages.has(dep)) visit(dep, [...path, name]);
  state.set(name, 'done');
}
for (const name of packages.keys()) visit(name, []);

if (errors.length > 0) {
  console.error(`Boundary check failed (${errors.length}):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`Boundary check passed: ${packages.size} packages, no disallowed edges, no cycles.`);
