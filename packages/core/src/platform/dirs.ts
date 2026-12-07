import { posix, win32 } from 'node:path';
import { getEnv, type PlatformContext } from './env.js';

export interface AppDirs {
  /** User configuration (`config.json`). */
  config: string;
  /** Durable data: global history, installed assets. */
  data: string;
  /** Regenerable data. */
  cache: string;
  /** Runtime state that should survive restarts but is not configuration. */
  state: string;
  logs: string;
}

const APP = 'zest';
const APP_TITLE = 'Zest';

/**
 * Platform-appropriate directories:
 * - Linux: XDG base directories.
 * - macOS: ~/Library/{Application Support,Caches,Logs}/Zest, unless XDG_CONFIG_HOME is set explicitly.
 * - Windows: %APPDATA%\Zest for configuration and data, %LOCALAPPDATA%\Zest for cache, state and logs.
 * `ZEST_HOME` overrides everything (portable installs, tests).
 */
export function resolveAppDirs(ctx: PlatformContext): AppDirs {
  const zestHome = getEnv(ctx, 'ZEST_HOME');
  const path = ctx.platform === 'win32' ? win32 : posix;

  if (zestHome) {
    return {
      config: zestHome,
      data: path.join(zestHome, 'data'),
      cache: path.join(zestHome, 'cache'),
      state: path.join(zestHome, 'state'),
      logs: path.join(zestHome, 'logs'),
    };
  }

  if (ctx.platform === 'win32') {
    const roaming = getEnv(ctx, 'APPDATA') ?? win32.join(ctx.homedir, 'AppData', 'Roaming');
    const local = getEnv(ctx, 'LOCALAPPDATA') ?? win32.join(ctx.homedir, 'AppData', 'Local');
    return {
      config: win32.join(roaming, APP_TITLE),
      data: win32.join(roaming, APP_TITLE, 'Data'),
      cache: win32.join(local, APP_TITLE, 'Cache'),
      state: win32.join(local, APP_TITLE, 'State'),
      logs: win32.join(local, APP_TITLE, 'Logs'),
    };
  }

  if (ctx.platform === 'darwin') {
    const xdgConfig = getEnv(ctx, 'XDG_CONFIG_HOME');
    const library = posix.join(ctx.homedir, 'Library');
    const support = posix.join(library, 'Application Support', APP_TITLE);
    return {
      config: xdgConfig ? posix.join(xdgConfig, APP) : support,
      data: support,
      cache: posix.join(library, 'Caches', APP_TITLE),
      state: posix.join(support, 'State'),
      logs: posix.join(library, 'Logs', APP_TITLE),
    };
  }

  const xdg = (name: string, fallback: string[]): string =>
    posix.join(getEnv(ctx, name) ?? posix.join(ctx.homedir, ...fallback), APP);
  const state = xdg('XDG_STATE_HOME', ['.local', 'state']);
  return {
    config: xdg('XDG_CONFIG_HOME', ['.config']),
    data: xdg('XDG_DATA_HOME', ['.local', 'share']),
    cache: xdg('XDG_CACHE_HOME', ['.cache']),
    state,
    logs: posix.join(state, 'logs'),
  };
}

/** Replaces the home directory prefix with `~` for display. */
export function tildify(path: string, home: string): string {
  if (!home) return path;
  if (path === home) return '~';
  for (const sep of ['/', '\\']) {
    if (path.startsWith(home + sep)) return `~${sep}${path.slice(home.length + 1)}`;
  }
  return path;
}
