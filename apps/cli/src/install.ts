import { realpathSync } from 'node:fs';
import { isSea } from 'node:sea';
import { PACKAGE } from './version.js';

/** How this copy of Zest was installed, which decides how it is upgraded. */
export type InstallKind = 'npm' | 'homebrew' | 'scoop' | 'winget' | 'standalone' | 'source';

export interface InstallInfo {
  kind: InstallKind;
  /** The command, or the step, that upgrades this installation. */
  upgrade: string;
}

const RELEASES = 'https://github.com/z3st-ai/cli/releases/latest';

/**
 * Pure: decides from the path of the running program (the executable for a
 * standalone build, the entry script otherwise). Package managers install
 * into recognizable folders; Homebrew installs the npm package, Scoop and
 * WinGet the standalone archive.
 */
export function detectInstall(input: { standalone: boolean; path: string }): InstallInfo {
  const p = input.path.replace(/\\/g, '/').toLowerCase();
  if (p.includes('/cellar/') || p.includes('/homebrew/') || p.includes('/linuxbrew/')) return { kind: 'homebrew', upgrade: 'brew upgrade z3st-ai/tap/zest' };
  if (p.includes('/scoop/apps/')) return { kind: 'scoop', upgrade: 'scoop update zest' };
  if (p.includes('/microsoft/winget/packages/') || p.includes('/microsoft/winget/links/')) return { kind: 'winget', upgrade: 'winget upgrade --id z3st-ai.zest' };
  if (input.standalone) return { kind: 'standalone', upgrade: `download the latest archive from ${RELEASES} and replace this folder` };
  if (p.includes(`/node_modules/${PACKAGE.name}/`)) return { kind: 'npm', upgrade: `npm install -g ${PACKAGE.name}@latest` };
  return { kind: 'source', upgrade: 'git pull, then pnpm install && pnpm build' };
}

/** The running installation. Launchers are often symlinks (npm, Homebrew, WinGet), so the real path decides. */
export function currentInstall(): InstallInfo {
  const standalone = isSea();
  const launched = standalone ? process.execPath : (process.argv[1] ?? '');
  let real = launched;
  try {
    real = realpathSync(launched);
  } catch {
    real = launched;
  }
  return detectInstall({ standalone, path: real });
}
