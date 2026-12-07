import { getEnv, isCI, type PlatformContext } from './env.js';

/** 0: no color · 1: 16 colors · 2: 256 colors · 3: truecolor. */
export type ColorLevel = 0 | 1 | 2 | 3;

export interface TerminalCapabilities {
  /** stdout is an interactive terminal. */
  isTTY: boolean;
  /** stdin is an interactive terminal (needed for the TUI and prompts). */
  isInteractive: boolean;
  colorLevel: ColorLevel;
  /** Box-drawing and symbol glyphs render correctly. */
  unicode: boolean;
  columns: number;
  rows: number;
  ci: boolean;
}

export interface TerminalStreams {
  stdoutIsTTY: boolean;
  stdinIsTTY: boolean;
  columns?: number | undefined;
  rows?: number | undefined;
}

/**
 * Detects terminal capabilities from the environment (graceful
 * degradation). Precedence: NO_COLOR > FORCE_COLOR > TERM=dumb > detection.
 */
export function detectTerminal(ctx: Pick<PlatformContext, 'platform' | 'env'>, streams: TerminalStreams): TerminalCapabilities {
  const env = (name: string): string | undefined => getEnv(ctx, name);
  const ci = isCI(ctx.env);
  return {
    isTTY: streams.stdoutIsTTY,
    isInteractive: streams.stdoutIsTTY && streams.stdinIsTTY && !ci,
    colorLevel: detectColorLevel(ctx, streams.stdoutIsTTY, ci),
    unicode: detectUnicode(ctx),
    columns: streams.columns && streams.columns > 0 ? streams.columns : Number(env('COLUMNS')) || 80,
    rows: streams.rows && streams.rows > 0 ? streams.rows : Number(env('LINES')) || 24,
    ci,
  };
}

function detectColorLevel(ctx: Pick<PlatformContext, 'platform' | 'env'>, isTTY: boolean, ci: boolean): ColorLevel {
  const env = (name: string): string | undefined => getEnv(ctx, name);
  if (env('NO_COLOR') !== undefined) return 0;
  const force = env('FORCE_COLOR');
  if (force !== undefined) {
    if (force === '0' || force === 'false') return 0;
    if (force === '2') return 2;
    if (force === '3') return 3;
    return 1;
  }
  const term = env('TERM') ?? '';
  if (term === 'dumb') return 0;
  if (!isTTY) return ci && env('GITHUB_ACTIONS') ? 1 : 0;
  const colorterm = (env('COLORTERM') ?? '').toLowerCase();
  if (colorterm === 'truecolor' || colorterm === '24bit') return 3;
  if (ctx.platform === 'win32') {
    // Windows Terminal and VS Code support truecolor; Windows 10+ conhost supports 256.
    if (env('WT_SESSION') || env('TERM_PROGRAM') === 'vscode') return 3;
    return 2;
  }
  const program = env('TERM_PROGRAM') ?? '';
  if (program === 'iTerm.app' || program === 'WezTerm' || program === 'vscode' || program === 'ghostty') return 3;
  if (/-256(color)?$/i.test(term) || program === 'Apple_Terminal') return 2;
  if (/^(xterm|screen|tmux|vt100|vt220|rxvt|linux|cygwin|ansi)/i.test(term)) return 1;
  return term ? 1 : 0;
}

function detectUnicode(ctx: Pick<PlatformContext, 'platform' | 'env'>): boolean {
  const env = (name: string): string | undefined => getEnv(ctx, name);
  if (ctx.platform === 'win32') {
    return Boolean(
      env('WT_SESSION') ||
        env('TERM_PROGRAM') === 'vscode' ||
        env('ConEmuTask') === '{cmd::Cmder}' ||
        env('TERMINAL_EMULATOR') === 'JetBrains-JediTerm' ||
        env('TERM') === 'xterm-256color' ||
        env('CI'),
    );
  }
  if (env('TERM') === 'linux') return false; // Linux virtual console.
  const locale = env('LC_ALL') ?? env('LC_CTYPE') ?? env('LANG') ?? '';
  return locale === '' || /UTF-?8/i.test(locale);
}

/** Glyphs with ASCII fallbacks for terminals without Unicode support. */
export function glyphs(unicode: boolean) {
  return unicode
    ? { prompt: '›', bullet: '•', check: '✓', cross: '✗', warn: '!', arrow: '→', ellipsis: '…', rule: '─', dot: '·', collapsed: '▸', expanded: '▾' }
    : { prompt: '>', bullet: '*', check: 'v', cross: 'x', warn: '!', arrow: '->', ellipsis: '...', rule: '-', dot: '-', collapsed: '+', expanded: '-' };
}
