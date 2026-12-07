import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { ZestError, isNodeError, newId, writeFileAtomic } from '@zest/core';

export interface Backup {
  id: string;
  /** The file that was overwritten, absolute. */
  original: string;
  /** Where its previous content is kept. */
  copy: string;
  createdAt: number;
}

/**
 * Keeps the previous content of files the tools overwrite or edit
 * under `.zest/cache/backups/<run>/`. A manifest per run lists
 * them so a change can be undone.
 */
export class BackupStore {
  readonly dir: string;
  readonly #manifest: string;
  readonly #backups: Backup[] = [];

  constructor(cacheDir: string, runId: string = newId('run')) {
    this.dir = path.join(cacheDir, 'backups', runId);
    this.#manifest = path.join(this.dir, 'manifest.json');
  }

  get backups(): readonly Backup[] {
    return this.#backups;
  }

  /** Copies `file` aside if it exists. Returns the backup, or undefined for a new file. */
  async save(file: string): Promise<Backup | undefined> {
    try {
      const s = await stat(file);
      if (!s.isFile()) return undefined;
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return undefined;
      throw error;
    }
    const id = newId('bak');
    const copy = path.join(this.dir, `${id}-${path.basename(file)}`);
    await mkdir(this.dir, { recursive: true });
    await copyFile(file, copy);
    const backup: Backup = { id, original: file, copy, createdAt: Date.now() };
    this.#backups.push(backup);
    await writeFileAtomic(this.#manifest, `${JSON.stringify(this.#backups, null, 2)}\n`);
    return backup;
  }

  /** Puts a backed-up file back. */
  async restore(id: string): Promise<Backup> {
    const backup = this.#backups.find((b) => b.id === id);
    if (!backup) throw new ZestError('not_found', `No backup ${id} in this run.`);
    await writeFileAtomic(backup.original, await readFile(backup.copy));
    return backup;
  }
}
