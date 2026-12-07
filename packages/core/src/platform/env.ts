import { homedir } from 'node:os';

export type PlatformId = 'darwin' | 'win32' | 'linux' | 'other';

/** Environment variables as a plain record, injectable for tests. */
export type Env = Readonly<Record<string, string | undefined>>;

export interface PlatformContext {
  platform: PlatformId;
  env: Env;
  homedir: string;
}

export function normalizePlatform(value: string): PlatformId {
  return value === 'darwin' || value === 'win32' || value === 'linux' ? value : 'other';
}

export function currentPlatformContext(): PlatformContext {
  return { platform: normalizePlatform(process.platform), env: process.env, homedir: homedir() };
}

/**
 * Reads a variable. Windows variable names are case-insensitive; Node's
 * `process.env` already is, but an injected record may not be.
 */
export function getEnv(ctx: Pick<PlatformContext, 'platform' | 'env'>, name: string): string | undefined {
  const direct = ctx.env[name];
  if (direct !== undefined || ctx.platform !== 'win32') return emptyToUndefined(direct);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(ctx.env)) {
    if (key.toLowerCase() === lower) return emptyToUndefined(value);
  }
  return undefined;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/** True when running under a CI system (common variables only). */
export function isCI(env: Env): boolean {
  return Boolean(env.CI && env.CI !== 'false') || Boolean(env.GITHUB_ACTIONS || env.BUILDKITE || env.TF_BUILD || env.GITLAB_CI);
}
