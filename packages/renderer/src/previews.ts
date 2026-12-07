import { ZestError } from '@zest/core';
import { startDevServer, type DevServerOptions } from './dev-server.js';
import { startStaticServer } from './static-server.js';

export interface PreviewInfo {
  id: string;
  kind: 'static' | 'dev';
  url: string;
  /** Folder served (static) or working folder of the command (dev). */
  root: string;
  command?: string;
  pid?: number;
  startedAt: number;
}

interface Entry {
  info: PreviewInfo;
  stop(): Promise<void>;
  tail?(lines?: number): string;
  running(): boolean;
}

/**
 * The previews this run started. Starting the same folder or command twice
 * returns the running preview; everything is stopped by `stopAll`.
 */
export class PreviewManager {
  readonly #entries = new Map<string, Entry>();
  #next = 1;
  readonly #now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
  }

  async startStatic(root: string): Promise<PreviewInfo> {
    const existing = this.#find((e) => e.info.kind === 'static' && e.info.root === root);
    if (existing) return existing.info;
    const server = await startStaticServer(root);
    const info: PreviewInfo = { id: `preview_${this.#next++}`, kind: 'static', url: server.url, root, startedAt: this.#now() };
    this.#entries.set(info.id, { info, stop: server.close, running: () => true });
    return info;
  }

  async startDev(options: DevServerOptions): Promise<PreviewInfo> {
    const existing = this.#find((e) => e.info.kind === 'dev' && e.info.command === options.command && e.info.root === options.cwd);
    if (existing) return existing.info;
    const server = await startDevServer(options);
    let alive = true;
    void server.exited.then(() => {
      alive = false;
    });
    const info: PreviewInfo = { id: `preview_${this.#next++}`, kind: 'dev', url: server.url, root: options.cwd, command: options.command, pid: server.pid, startedAt: this.#now() };
    this.#entries.set(info.id, { info, stop: server.stop, tail: server.tail, running: () => alive });
    return info;
  }

  list(): PreviewInfo[] {
    this.#prune();
    return [...this.#entries.values()].map((e) => e.info);
  }

  get(id: string): PreviewInfo | undefined {
    this.#prune();
    return this.#entries.get(id)?.info;
  }

  /** Recent output of a dev server. */
  output(id: string, lines = 40): string {
    const entry = this.#entries.get(id);
    if (!entry) throw new ZestError('not_found', `There is no preview ${id}.`);
    return entry.tail?.(lines) ?? '';
  }

  async stop(id: string): Promise<boolean> {
    const entry = this.#entries.get(id);
    if (!entry) return false;
    this.#entries.delete(id);
    await entry.stop();
    return true;
  }

  async stopAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all(entries.map((e) => e.stop().catch(() => undefined)));
  }

  #find(match: (e: Entry) => boolean): Entry | undefined {
    this.#prune();
    return [...this.#entries.values()].find(match);
  }

  /** Forgets dev servers that exited on their own. */
  #prune(): void {
    for (const [id, entry] of this.#entries) if (!entry.running()) this.#entries.delete(id);
  }
}
