import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { getEnv, type PlatformContext } from './env.js';

export type ExecutableCheck = (path: string) => boolean;

export const isExecutableFile: ExecutableCheck = (path) => {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Finds an executable on PATH without spawning a shell. On Windows, tries each
 * PATHEXT extension (and the bare name when it already has an extension).
 */
export function which(
  command: string,
  ctx: Pick<PlatformContext, 'platform' | 'env'>,
  check: ExecutableCheck = isExecutableFile,
): string | undefined {
  const isWin = ctx.platform === 'win32';
  const path = isWin ? win32 : posix;
  const pathVar = getEnv(ctx, 'PATH') ?? '';
  const exts = isWin
    ? (getEnv(ctx, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];

  const candidatesFor = (base: string): string[] => {
    if (!isWin) return [base];
    const hasExt = exts.includes(path.extname(base).toLowerCase());
    return hasExt ? [base] : exts.map((ext) => base + ext);
  };

  if (command.includes('/') || (isWin && command.includes('\\'))) {
    return candidatesFor(command).find(check);
  }
  for (const dir of pathVar.split(isWin ? ';' : ':')) {
    if (!dir) continue;
    const clean = isWin ? dir.replace(/^"(.*)"$/, '$1') : dir;
    const found = candidatesFor(path.join(clean, command)).find(check);
    if (found) return found;
  }
  return undefined;
}
