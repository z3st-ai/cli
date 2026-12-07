import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { sleep } from './abort.js';
import { ZestError } from './errors.js';

export function isNodeError(error: unknown, code?: string): error is NodeJS.ErrnoException {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return code === undefined || (error as NodeJS.ErrnoException).code === code;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export interface AtomicWriteOptions {
  /** File mode for a new file (POSIX only). Existing files keep their mode. */
  mode?: number;
  /** Ensure the parent directory exists first. Default true. */
  createDirs?: boolean;
}

/** Codes Windows returns transiently when antivirus or the indexer holds the target open. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Writes a file so that readers see either the old or the new contents, never
 * a partial write: write a temp file in the same directory, fsync, then rename
 * over the target. On Windows, rename is retried for transient sharing violations.
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const dir = dirname(path);
  if (options.createDirs !== false) await mkdir(dir, { recursive: true });
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);

  let mode = options.mode;
  try {
    mode = (await stat(path)).mode & 0o7777;
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }

  const handle = await open(temp, 'wx', mode ?? 0o666);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  await handle.close();

  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temp, path);
      break;
    } catch (error) {
      const code = isNodeError(error) ? error.code : undefined;
      if (code && TRANSIENT_RENAME_CODES.has(code) && attempt < 8) {
        await sleep(15 * attempt);
        continue;
      }
      await unlink(temp).catch(() => undefined);
      throw new ZestError('io_error', `Could not write ${path}: ${(error as Error).message}`, { cause: error });
    }
  }
  if (mode !== undefined && process.platform !== 'win32') await chmod(path, mode).catch(() => undefined);
}

/** Reads and parses JSON; returns undefined when the file does not exist. Throws on invalid JSON. */
export async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined;
    throw error;
  }
  try {
    return JSON.parse(stripBom(text)) as unknown;
  } catch (error) {
    throw new ZestError('config_invalid', `${path} is not valid JSON: ${(error as Error).message}`, { cause: error });
  }
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
