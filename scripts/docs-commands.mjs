#!/usr/bin/env node
// Writes docs/reference/commands.md from the built CLI's own help model
// (apps/cli/src/reference.ts). Run after `pnpm build`:
//
//   pnpm docs:commands
//
// apps/cli/test/reference.test.ts fails when the file is out of date.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps', 'cli', 'dist');
const { createProgram } = await import(pathToFileURL(path.join(dist, 'main.js')).href);
const { nodeIO } = await import(pathToFileURL(path.join(dist, 'io.js')).href);
const { commandReference } = await import(pathToFileURL(path.join(dist, 'reference.js')).href);

const file = path.join(root, 'docs', 'reference', 'commands.md');
await writeFile(file, commandReference(createProgram(nodeIO(), {})));
console.log(`wrote ${path.relative(root, file)}`);
