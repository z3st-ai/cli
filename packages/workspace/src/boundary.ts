import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ZestError, isNodeError, type PlatformId } from '@zest/core';

export interface ResolvedPath {
  /** Absolute path as requested (normalized, symlinks not resolved). */
  absolute: string;
  /** Path relative to the workspace root, with forward slashes; `undefined` when outside. */
  relative: string | undefined;
  /** Whether the target, after resolving symlinks, is inside the workspace root. */
  inside: boolean;
  /** The lexical path is inside the workspace but a symlink takes it outside. */
  symlinkEscape: boolean;
  /** Real path of the target, or of its deepest existing ancestor plus the remaining segments. */
  real: string;
  exists: boolean;
}

/**
 * Whether `child` is `parent` or below it. Pure: the path flavor follows the
 * platform so Windows rules are testable anywhere. Case-insensitive when asked
 * (Windows; the lexical check on macOS).
 */
export function isWithin(parent: string, child: string, platform: PlatformId, caseInsensitive = platform === 'win32'): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  let a = p.resolve(parent);
  let b = p.resolve(child);
  if (caseInsensitive) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === b) return true;
  const rel = p.relative(a, b);
  // ".." or "../x" leaves the parent; a name that merely starts with dots ("..foo") does not.
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Rejects path strings that are never legitimate workspace paths: NUL bytes,
 * and on Windows device namespaces, alternate data streams and reserved device names.
 */
export function assertSafePathString(input: string, platform: PlatformId): void {
  if (input.includes('\0')) throw new ZestError('invalid_request', 'Path contains a NUL byte.');
  if (platform !== 'win32') return;
  if (/^[\\/]{2}[?.][\\/]/.test(input)) {
    throw new ZestError('workspace_boundary', `Device paths are not allowed: ${input}`);
  }
  const segments = input.split(/[\\/]/);
  for (const [i, segment] of segments.entries()) {
    // "C:" is allowed as the first segment; any other colon names an alternate data stream.
    if (segment.includes(':') && !(i === 0 && /^[A-Za-z]:$/.test(segment))) {
      throw new ZestError('workspace_boundary', `Alternate data streams are not allowed: ${input}`);
    }
    if (WINDOWS_RESERVED.test(segment.replace(/[ .]+$/, ''))) {
      throw new ZestError('workspace_boundary', `"${segment}" is a reserved device name on Windows.`);
    }
  }
}

/**
 * The workspace root and the checks every file operation goes through.
 * Containment is decided on real paths (symlinks resolved), so a link inside
 * the workspace that points elsewhere is treated as outside.
 *
 * Known limits: a check and the following file operation are not atomic, and
 * hard links cannot be detected. Both require an attacker already able to
 * write in the workspace.
 */
export class WorkspaceBoundary {
  readonly root: string;
  readonly platform: PlatformId;
  readonly homedir: string;

  private constructor(root: string, platform: PlatformId, homedir: string) {
    this.root = root;
    this.platform = platform;
    this.homedir = homedir;
  }

  /** Opens a workspace; the root must exist and is stored as its real path. */
  static async open(root: string, options: { platform: PlatformId; homedir: string }): Promise<WorkspaceBoundary> {
    let real: string;
    try {
      real = await realpath(path.resolve(root));
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) throw new ZestError('not_found', `Workspace folder does not exist: ${root}`);
      throw error;
    }
    return new WorkspaceBoundary(real, options.platform, options.homedir);
  }

  /** Resolves a path given by a user or a model: relative to the root, `~` expanded. */
  async resolve(input: string): Promise<ResolvedPath> {
    assertSafePathString(input, this.platform);
    const expanded = input === '~' ? this.homedir : /^~[\\/]/.test(input) ? path.join(this.homedir, input.slice(2)) : input;
    const absolute = path.resolve(this.root, expanded);
    const lexicalInside = isWithin(this.root, absolute, this.platform, this.platform !== 'linux' && this.platform !== 'other');
    const { real, exists } = await realOf(absolute);
    // Real paths are canonical, so the comparison is exact except on Windows.
    const inside = isWithin(this.root, real, this.platform);
    return {
      absolute,
      relative: inside ? toPosix(path.relative(this.root, real)) || '.' : undefined,
      inside,
      symlinkEscape: lexicalInside && !inside,
      real,
      exists,
    };
  }

  /** Resolves and requires the result to be inside the workspace. */
  async resolveInside(input: string): Promise<ResolvedPath & { relative: string }> {
    const resolved = await this.resolve(input);
    if (!resolved.inside || resolved.relative === undefined) {
      throw new ZestError(
        'workspace_boundary',
        resolved.symlinkEscape
          ? `${input} is a symbolic link (or inside one) that points outside the workspace.`
          : `${input} is outside the workspace (${this.root}).`,
      );
    }
    return resolved as ResolvedPath & { relative: string };
  }
}

async function realOf(absolute: string, depth = 0): Promise<{ real: string; exists: boolean }> {
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return { real: tail.length > 0 ? path.join(real, ...[...tail].reverse()) : real, exists: tail.length === 0 };
    } catch (error) {
      if (!isNodeError(error, 'ENOENT') && !isNodeError(error, 'ENOTDIR')) throw error;
      // A dangling symlink: writing through it would create its target, so follow it.
      const link = await readlink(current).catch(() => undefined);
      if (link !== undefined) {
        if (depth >= 40) throw new ZestError('workspace_boundary', `Too many levels of symbolic links: ${absolute}`);
        const target = path.resolve(path.dirname(current), link);
        return realOf(tail.length > 0 ? path.join(target, ...[...tail].reverse()) : target, depth + 1);
      }
      const parent = path.dirname(current);
      if (parent === current) return { real: absolute, exists: false };
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}
