import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ZestError, isNodeError, pathExists, stripBom, writeFileAtomic } from '@zest/core';

/** The project metadata layout (.zest/ and ZEST.md). */
export interface ZestLayout {
  dir: string;
  config: string;
  designTokens: string;
  sessions: string;
  artifacts: string;
  screenshots: string;
  cache: string;
  instructions: string;
}

export function zestLayout(root: string): ZestLayout {
  const dir = path.join(root, '.zest');
  return {
    dir,
    config: path.join(dir, 'config.json'),
    designTokens: path.join(dir, 'design-tokens.json'),
    sessions: path.join(dir, 'sessions'),
    artifacts: path.join(dir, 'artifacts'),
    screenshots: path.join(dir, 'screenshots'),
    cache: path.join(dir, 'cache'),
    instructions: path.join(root, 'ZEST.md'),
  };
}

/** Generated state that should not be committed. Config, tokens and artifacts may be. */
const ZEST_GITIGNORE = `# Zest local state (zest init)
sessions/
cache/
screenshots/
`;

export const ZEST_MD_TEMPLATE = `# ZEST.md

Project instructions for Zest. Zest reads this file at the start of every
session and treats it as the project's standing requirements.

## Project

What this product is, who uses it, and what the interface must help them do.

## Design principles

## Brand guidelines

Colors, typography, logo usage, voice.

## Implementation constraints

Frameworks, component libraries and conventions the code must follow.

## Preferred technologies

## Prohibited visual patterns

Patterns that must never appear in this project's interfaces.
`;

export interface InitResult {
  created: string[];
  existing: string[];
}

/** Creates the .zest/ layout and a ZEST.md scaffold. Never overwrites existing files. */
export async function initWorkspace(root: string, options: { instructions?: boolean } = {}): Promise<InitResult> {
  const layout = zestLayout(root);
  const result: InitResult = { created: [], existing: [] };
  for (const dir of [layout.dir, layout.sessions, layout.artifacts, layout.screenshots, layout.cache]) {
    if (await pathExists(dir)) result.existing.push(dir);
    else {
      await mkdir(dir, { recursive: true });
      result.created.push(dir);
    }
  }
  const files: Array<[string, string]> = [
    [layout.config, '{}\n'],
    [path.join(layout.dir, '.gitignore'), ZEST_GITIGNORE],
  ];
  if (options.instructions !== false) files.push([layout.instructions, ZEST_MD_TEMPLATE]);
  for (const [file, content] of files) {
    if (await pathExists(file)) result.existing.push(file);
    else {
      await writeFileAtomic(file, content);
      result.created.push(file);
    }
  }
  return result;
}

/** Above this, ZEST.md is truncated before it reaches a model. */
export const MAX_INSTRUCTIONS_BYTES = 64 * 1024;

export interface ProjectInstructions {
  path: string;
  text: string;
  truncated: boolean;
}

/** Loads ZEST.md from the workspace root, if present. */
export async function loadInstructions(root: string): Promise<ProjectInstructions | undefined> {
  const file = zestLayout(root).instructions;
  let size: number;
  try {
    const s = await stat(file);
    if (!s.isFile()) return undefined;
    size = s.size;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined;
    throw new ZestError('io_error', `Could not read ${file}: ${(error as Error).message}`, { cause: error });
  }
  const raw = stripBom(await readFile(file, 'utf8'));
  const truncated = size > MAX_INSTRUCTIONS_BYTES;
  const text = truncated ? Buffer.from(raw, 'utf8').subarray(0, MAX_INSTRUCTIONS_BYTES).toString('utf8').replace(/�$/, '') : raw;
  return { path: file, text, truncated };
}

/** Walks up from `start` to the nearest folder with a .zest/ directory or .git; falls back to `start`. */
export async function findWorkspaceRoot(start: string): Promise<string> {
  let current = path.resolve(start);
  for (;;) {
    if ((await pathExists(path.join(current, '.zest'))) || (await pathExists(path.join(current, '.git')))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start);
    current = parent;
  }
}
