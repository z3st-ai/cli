#!/usr/bin/env node
// Removes build output from every workspace package. Cross-platform (no `rm -rf`).
import { readdirSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
let removed = 0;
for (const group of ['packages', 'apps']) {
  const base = join(root, group);
  if (!existsSync(base)) continue;
  for (const name of readdirSync(base)) {
    for (const target of ['dist', 'tsconfig.tsbuildinfo']) {
      const p = join(base, name, target);
      if (existsSync(p)) {
        rmSync(p, { recursive: true, force: true });
        removed++;
      }
    }
  }
}
console.log(`Removed ${removed} build artifact(s).`);
