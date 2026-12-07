import { existsSync } from 'node:fs';
import path from 'node:path';
import { ZestError, getEnv, which, type PlatformContext } from '@zest/core';

export type BrowserSource = 'config' | 'playwright' | 'system';

export interface ResolvedBrowser {
  executablePath: string;
  source: BrowserSource;
}

/** Known install locations of Chromium-based browsers, most preferred first. */
export function systemBrowserCandidates(ctx: PlatformContext): string[] {
  if (ctx.platform === 'win32') {
    const roots = [getEnv(ctx, 'PROGRAMFILES'), getEnv(ctx, 'PROGRAMFILES(X86)'), getEnv(ctx, 'LOCALAPPDATA')].filter((r): r is string => Boolean(r));
    const rel = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Chromium\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ];
    return rel.flatMap((r) => roots.map((root) => path.win32.join(root, r)));
  }
  if (ctx.platform === 'darwin') {
    const apps = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Chromium.app/Contents/MacOS/Chromium',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    return apps.flatMap((a) => [path.posix.join('/Applications', a), path.posix.join(ctx.homedir, 'Applications', a)]);
  }
  return ['/snap/bin/chromium'];
}

/** Commands looked up on PATH (Linux mostly; also covers Homebrew and Scoop shims). */
export const BROWSER_COMMANDS = [
  'chromium',
  'chromium-browser',
  'google-chrome',
  'google-chrome-stable',
  'microsoft-edge',
  'microsoft-edge-stable',
  'brave-browser',
];

export interface ResolveBrowserOptions {
  /** `renderer.executablePath` (or ZEST_BROWSER_PATH, which config maps to it). */
  configured?: string;
  ctx: PlatformContext;
  /** Injected for tests. */
  exists?: (p: string) => boolean;
  playwrightPath?: () => Promise<string | undefined>;
}

/**
 * Finds a browser without downloading one: the configured path, then
 * a Playwright-managed Chromium if one was installed, then a system browser.
 */
export async function resolveBrowser(options: ResolveBrowserOptions): Promise<ResolvedBrowser> {
  const exists = options.exists ?? existsSync;
  if (options.configured) {
    if (!exists(options.configured)) {
      throw new ZestError('browser_unavailable', `The configured browser does not exist: ${options.configured}`, {
        hint: 'Fix renderer.executablePath (or ZEST_BROWSER_PATH), or remove it to use an installed Chrome, Edge or Chromium.',
      });
    }
    return { executablePath: options.configured, source: 'config' };
  }
  const managed = await (options.playwrightPath ?? playwrightManagedPath)();
  if (managed && exists(managed)) return { executablePath: managed, source: 'playwright' };
  for (const candidate of systemBrowserCandidates(options.ctx)) {
    if (exists(candidate)) return { executablePath: candidate, source: 'system' };
  }
  for (const command of BROWSER_COMMANDS) {
    const found = await which(command, options.ctx);
    if (found) return { executablePath: found, source: 'system' };
  }
  throw new ZestError('browser_unavailable', 'No Chromium-based browser was found.', {
    hint: 'Install Google Chrome, Microsoft Edge or Chromium; or run `npx playwright install chromium`; or set renderer.executablePath to a Chromium-based browser.',
  });
}

async function playwrightManagedPath(): Promise<string | undefined> {
  try {
    const { chromium } = await loadPlaywright();
    return chromium.executablePath();
  } catch {
    return undefined;
  }
}

/** Loaded on first use, so commands that never render do not load Playwright. */
export async function loadPlaywright(): Promise<typeof import('playwright-core')> {
  const mod = (await import('playwright-core')) as typeof import('playwright-core') & { default?: typeof import('playwright-core') };
  return mod.default ?? mod;
}
