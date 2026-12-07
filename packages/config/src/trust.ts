import { join, resolve } from 'node:path';
import { z } from 'zod';
import { readJsonFile, resolveAppDirs, writeFileAtomic, type PlatformContext } from '@zest/core';

const TrustFileSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(z.string(), z.object({ trustedAt: z.string() })),
});

/**
 * Remembers which workspaces the user trusts. Trust lets a project's
 * `.zest/config.json` set security-sensitive keys (TRUST_REQUIRED_PATHS).
 * Stored per user, never inside the project.
 */
export class TrustStore {
  readonly path: string;
  readonly #caseInsensitive: boolean;

  constructor(ctx: PlatformContext, path?: string) {
    this.path = path ?? join(resolveAppDirs(ctx).state, 'trusted-workspaces.json');
    this.#caseInsensitive = ctx.platform === 'win32' || ctx.platform === 'darwin';
  }

  async isTrusted(workspaceRoot: string): Promise<boolean> {
    const data = await this.#read();
    return this.#key(workspaceRoot) in data.workspaces;
  }

  async trust(workspaceRoot: string): Promise<void> {
    const data = await this.#read();
    data.workspaces[this.#key(workspaceRoot)] = { trustedAt: new Date().toISOString() };
    await writeFileAtomic(this.path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  }

  async revoke(workspaceRoot: string): Promise<boolean> {
    const data = await this.#read();
    const key = this.#key(workspaceRoot);
    if (!(key in data.workspaces)) return false;
    delete data.workspaces[key];
    await writeFileAtomic(this.path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    return true;
  }

  async list(): Promise<Array<{ path: string; trustedAt: string }>> {
    const data = await this.#read();
    return Object.entries(data.workspaces).map(([path, v]) => ({ path, trustedAt: v.trustedAt }));
  }

  #key(workspaceRoot: string): string {
    const abs = resolve(workspaceRoot);
    return this.#caseInsensitive ? abs.toLowerCase() : abs;
  }

  async #read(): Promise<z.infer<typeof TrustFileSchema>> {
    let raw: unknown;
    try {
      raw = await readJsonFile(this.path);
    } catch {
      raw = undefined;
    }
    const parsed = TrustFileSchema.safeParse(raw);
    // A missing or corrupt file means "nothing trusted": the safe default.
    return parsed.success ? parsed.data : { version: 1, workspaces: {} };
  }
}
