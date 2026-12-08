import { posix } from 'node:path';
import { getEnv, type PlatformContext } from './env.js';
import { which, type ExecutableCheck, isExecutableFile } from './which.js';

export type ShellKind = 'pwsh' | 'powershell' | 'cmd' | 'posix';

export interface ShellInfo {
  kind: ShellKind;
  /** Absolute path, or a bare name resolved through PATH at spawn time. */
  path: string;
  /** Human-readable name, shown to the model so it writes commands in the right dialect. */
  displayName: string;
}

export interface ShellInvocation {
  file: string;
  args: string[];
  /** Windows only: pass args unquoted (required for cmd.exe's own quoting rules). */
  windowsVerbatimArguments: boolean;
}

/** `shell` config values: a kind, or an absolute path to a shell executable. */
export type ShellPreference = 'auto' | ShellKind | (string & {});

/**
 * Picks the shell for `execute_command`. Bash is never assumed.
 * - Windows: PowerShell 7 (`pwsh`) → Windows PowerShell → cmd (`ComSpec`).
 * - Elsewhere: `$SHELL` when it is bash, zsh, dash, ksh or sh (POSIX syntax), else `/bin/sh`.
 */
export function resolveShell(
  ctx: Pick<PlatformContext, 'platform' | 'env'>,
  preference: ShellPreference = 'auto',
  check: ExecutableCheck = isExecutableFile,
): ShellInfo {
  if (ctx.platform === 'win32') {
    const cmdPath = getEnv(ctx, 'ComSpec') ?? 'C:\\Windows\\System32\\cmd.exe';
    const pick = (kind: ShellKind): ShellInfo | undefined => {
      if (kind === 'cmd') return { kind, path: cmdPath, displayName: 'cmd.exe' };
      if (kind === 'pwsh') {
        const p = which('pwsh', ctx, check);
        return p ? { kind, path: p, displayName: 'PowerShell 7 (pwsh)' } : undefined;
      }
      if (kind === 'powershell') {
        const p = which('powershell', ctx, check) ?? 'powershell.exe';
        return { kind, path: p, displayName: 'Windows PowerShell' };
      }
      return undefined;
    };
    if (preference !== 'auto' && isShellKind(preference)) {
      const chosen = pick(preference);
      if (chosen) return chosen;
    } else if (preference !== 'auto') {
      return { kind: inferKind(preference), path: preference, displayName: preference };
    }
    return pick('pwsh') ?? (pick('powershell') as ShellInfo);
  }

  if (preference !== 'auto' && !isShellKind(preference)) {
    return { kind: 'posix', path: preference, displayName: posix.basename(preference) };
  }
  const envShell = getEnv(ctx, 'SHELL');
  if (envShell && /\/(bash|zsh|dash|ksh|sh)$/.test(envShell) && check(envShell)) {
    return { kind: 'posix', path: envShell, displayName: posix.basename(envShell) };
  }
  return { kind: 'posix', path: '/bin/sh', displayName: 'sh' };
}

/**
 * PowerShell's -Command exits 1 for any failure, so a program's own exit code
 * would be lost. The script ends by exiting with the code of the last program
 * when the last command failed. The command is on its own lines, so a trailing
 * comment in it cannot swallow what follows.
 */
function powershellScript(command: string): string {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $global:LASTEXITCODE = 0',
    command,
    'if (-not $?) { if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE } else { exit 1 } }',
  ].join('\n');
}

function isShellKind(value: string): value is ShellKind {
  return value === 'pwsh' || value === 'powershell' || value === 'cmd' || value === 'posix';
}

function inferKind(path: string): ShellKind {
  const base = path.toLowerCase().replace(/^.*[\\/]/, '');
  if (base.startsWith('pwsh')) return 'pwsh';
  if (base.startsWith('powershell')) return 'powershell';
  if (base.startsWith('cmd')) return 'cmd';
  return 'posix';
}

/**
 * Builds the argument vector that runs `command` in `shell`. PowerShell and cmd
 * are switched to UTF-8 output first, so non-ASCII output is not garbled.
 */
export function shellInvocation(shell: ShellInfo, command: string): ShellInvocation {
  switch (shell.kind) {
    case 'pwsh':
    case 'powershell':
      return {
        file: shell.path,
        args: [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          powershellScript(command),
        ],
        windowsVerbatimArguments: false,
      };
    case 'cmd':
      // Same form Node uses for `shell: true`: /d (no AutoRun) /s (strip outer quotes) /c.
      return {
        file: shell.path,
        args: ['/d', '/s', '/c', `"chcp 65001 >nul & ${command}"`],
        windowsVerbatimArguments: true,
      };
    case 'posix':
      return { file: shell.path, args: ['-c', command], windowsVerbatimArguments: false };
  }
}
