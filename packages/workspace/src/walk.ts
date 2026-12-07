import { lstat, open, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import picomatch from 'picomatch';
import { ZestError, isNodeError, throwIfAborted } from '@zest/core';
import { toPosix } from './boundary.js';

/** Never walked or searched, whatever .gitignore says. */
export const ALWAYS_IGNORED = ['.git/', 'node_modules/', '.zest/sessions/', '.zest/cache/', '.DS_Store', 'Thumbs.db'];

export interface WalkEntry {
  /** Relative to the workspace root, forward slashes. */
  relative: string;
  absolute: string;
  type: 'file' | 'directory' | 'symlink';
  size?: number;
}

export interface WalkOptions {
  /** Directory to start from, relative to the root. Default: the root. */
  from?: string;
  maxDepth?: number;
  /** Stop after this many entries. */
  maxEntries?: number;
  /** Also yield entries .gitignore excludes (ALWAYS_IGNORED still applies). */
  includeIgnored?: boolean;
  /** Only files matching one of these globs (relative to the root), e.g. "src/**\/*.tsx". */
  include?: string[];
  signal?: AbortSignal;
}

interface Matcher {
  base: string;
  ig: Ignore;
}

/**
 * Walks the workspace breadth-first in name order, honoring nested
 * .gitignore files. Directory symlinks are reported but not followed (no
 * cycles, no escapes).
 */
export async function* walk(root: string, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const always = ignore().add(ALWAYS_IGNORED);
  const include = options.include?.length ? picomatch(options.include, { dot: true }) : undefined;
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const maxEntries = options.maxEntries ?? Number.POSITIVE_INFINITY;
  const start = options.from ? toPosix(path.normalize(options.from)).replace(/^\.\/?|\/$/g, '') : '';

  const rootMatchers = options.includeIgnored ? [] : await ancestorMatchers(root, start);
  const queue: Array<{ rel: string; depth: number; matchers: Matcher[] }> = [{ rel: start, depth: 0, matchers: rootMatchers }];
  let count = 0;

  while (queue.length > 0) {
    throwIfAborted(options.signal);
    const { rel, depth, matchers: inherited } = queue.shift()!;
    const dirAbs = path.join(root, rel);
    let matchers = inherited;
    if (!options.includeIgnored) {
      const own = await loadIgnore(dirAbs);
      if (own) matchers = [...inherited, { base: rel, ig: own }];
    }
    let names: string[];
    try {
      names = (await readdir(dirAbs)).sort();
    } catch (error) {
      if (isNodeError(error, 'ENOENT') || isNodeError(error, 'EACCES') || isNodeError(error, 'EPERM') || isNodeError(error, 'ENOTDIR')) continue;
      throw error;
    }
    for (const name of names) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = path.join(dirAbs, name);
      let info;
      try {
        info = await lstat(childAbs);
      } catch {
        continue; // vanished while walking
      }
      const isDir = info.isDirectory();
      const probe = isDir ? `${childRel}/` : childRel;
      if (always.ignores(probe)) continue;
      if (!options.includeIgnored && isIgnored(matchers, probe)) continue;
      if (info.isSymbolicLink()) {
        if (!include || include(childRel)) {
          yield { relative: childRel, absolute: childAbs, type: 'symlink' };
          if (++count >= maxEntries) return;
        }
        continue;
      }
      if (isDir) {
        if (!include) {
          yield { relative: childRel, absolute: childAbs, type: 'directory' };
          if (++count >= maxEntries) return;
        }
        if (depth + 1 < maxDepth) queue.push({ rel: childRel, depth: depth + 1, matchers });
      } else if (info.isFile()) {
        if (include && !include(childRel)) continue;
        yield { relative: childRel, absolute: childAbs, type: 'file', size: info.size };
        if (++count >= maxEntries) return;
      }
    }
  }
}

async function loadIgnore(dir: string): Promise<Ignore | undefined> {
  try {
    const text = await readFile(path.join(dir, '.gitignore'), 'utf8');
    return ignore().add(text);
  } catch {
    return undefined;
  }
}

/** .gitignore files of the directories above a walk's starting point. */
async function ancestorMatchers(root: string, start: string): Promise<Matcher[]> {
  const matchers: Matcher[] = [];
  const parts = start ? start.split('/') : [];
  for (let i = 0; i < parts.length; i++) {
    const base = parts.slice(0, i).join('/');
    const ig = await loadIgnore(path.join(root, base));
    if (ig) matchers.push({ base, ig });
  }
  return matchers;
}

/** The deepest .gitignore with an opinion wins, which approximates git's precedence. */
function isIgnored(matchers: Matcher[], rel: string): boolean {
  let ignored = false;
  for (const { base, ig } of matchers) {
    const sub = base ? (rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : undefined) : rel;
    if (!sub) continue;
    const result = ig.test(sub);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

export interface SearchOptions {
  /** Literal text unless `regex` is true. */
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  include?: string[];
  from?: string;
  maxResults?: number;
  /** Files larger than this are skipped. Default 1 MiB. */
  maxFileBytes?: number;
  signal?: AbortSignal;
}

export interface SearchMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  filesSearched: number;
  truncated: boolean;
  skipped: { binary: number; large: number };
}

const MAX_LINE_CHARS = 300;

/** Content search over text files, honoring the same ignore rules as `walk`. */
export async function searchFiles(root: string, options: SearchOptions): Promise<SearchResult> {
  if (options.query.length === 0) throw new ZestError('invalid_request', 'Search query is empty.');
  let pattern: RegExp;
  try {
    const flags = options.caseSensitive ? 'g' : 'gi';
    pattern = options.regex ? new RegExp(options.query, flags) : new RegExp(escapeRegExp(options.query), flags);
  } catch (error) {
    throw new ZestError('invalid_request', `Invalid regular expression: ${(error as Error).message}`);
  }
  const maxResults = options.maxResults ?? 200;
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
  const result: SearchResult = { matches: [], filesSearched: 0, truncated: false, skipped: { binary: 0, large: 0 } };

  for await (const entry of walk(root, {
    ...(options.from ? { from: options.from } : {}),
    ...(options.include ? { include: options.include } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })) {
    if (entry.type !== 'file') continue;
    if ((entry.size ?? 0) > maxFileBytes) {
      result.skipped.large++;
      continue;
    }
    if (await isBinaryFile(entry.absolute)) {
      result.skipped.binary++;
      continue;
    }
    result.filesSearched++;
    const text = await readFile(entry.absolute, 'utf8').catch(() => '');
    const lines = text.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      pattern.lastIndex = 0;
      const m = pattern.exec(line);
      if (!m) continue;
      result.matches.push({ path: entry.relative, line: i + 1, column: m.index + 1, text: clipLine(line, m.index) });
      if (result.matches.length >= maxResults) {
        result.truncated = true;
        return result;
      }
    }
  }
  return result;
}

function clipLine(line: string, at: number): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const start = Math.max(0, at - 80);
  return `${start > 0 ? '…' : ''}${line.slice(start, start + MAX_LINE_CHARS)}…`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** NUL byte in the first 8 KiB, the same heuristic git uses. */
export async function isBinaryFile(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return true;
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}
