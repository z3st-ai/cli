import { ZestError, getEnv, redactor, type PlatformContext } from '@zest/core';
import type { ProviderConfig } from './schema.js';

export const CREDENTIAL_SERVICE = 'zest';

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200);

/** A secret store keyed by provider id. */
export interface CredentialStore {
  readonly name: string;
  /** False when the platform store cannot be used (for example no Secret Service on a headless server). */
  available(): Promise<boolean>;
  /** After `available()` returned false: why, for diagnostics (never contains a secret). */
  unavailableReason?(): string | undefined;
  get(account: string): Promise<string | undefined>;
  set(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<boolean>;
}

type KeyringModule = typeof import('@napi-rs/keyring');
type KeyringEntry = InstanceType<KeyringModule['AsyncEntry']>;

/**
 * OS credential store through @napi-rs/keyring: macOS Keychain, Windows
 * Credential Manager, Secret Service on Linux. Loaded lazily, so a platform
 * without a prebuilt binary degrades to "unavailable" instead of crashing.
 */
export class KeyringCredentialStore implements CredentialStore {
  readonly name = 'os-keyring';
  readonly #import: () => Promise<KeyringModule>;
  #module: Promise<KeyringModule | undefined> | undefined;
  #probe: Promise<boolean> | undefined;
  #reason: string | undefined;

  /** `load` replaces the module import, for tests. */
  constructor(options: { load?: () => Promise<KeyringModule> } = {}) {
    this.#import = options.load ?? (() => import('@napi-rs/keyring'));
  }

  async available(): Promise<boolean> {
    this.#probe ??= (async () => {
      const mod = await this.#load();
      if (!mod) return false;
      try {
        await new mod.AsyncEntry(CREDENTIAL_SERVICE, '__zest_probe__').getPassword();
        return true;
      } catch (error) {
        this.#reason = `the OS credential service did not answer (${firstLine(error)})`;
        return false;
      }
    })();
    return this.#probe;
  }

  unavailableReason(): string | undefined {
    return this.#reason;
  }

  async get(account: string): Promise<string | undefined> {
    const entry = await this.#entry(account);
    if (!entry) return undefined;
    try {
      return (await entry.getPassword()) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async set(account: string, secret: string): Promise<void> {
    const entry = await this.#entry(account);
    if (!entry) throw unavailableError();
    try {
      await entry.setPassword(secret);
    } catch (error) {
      throw new ZestError('io_error', `Could not save the credential: ${(error as Error).message}`, { cause: error, hint: unavailableHint });
    }
  }

  async delete(account: string): Promise<boolean> {
    const entry = await this.#entry(account);
    if (!entry) return false;
    try {
      return await entry.deletePassword();
    } catch {
      return false;
    }
  }

  async #entry(account: string): Promise<KeyringEntry | undefined> {
    if (!(await this.available())) return undefined;
    const mod = await this.#load();
    return mod ? new mod.AsyncEntry(CREDENTIAL_SERVICE, account) : undefined;
  }

  #load(): Promise<KeyringModule | undefined> {
    this.#module ??= this.#import().then(
      (m) => m,
      (error: unknown) => {
        this.#reason = `the keyring module did not load (${firstLine(error)})`;
        return undefined;
      },
    );
    return this.#module;
  }
}

/** In-memory store for tests and for `--no-keyring`. */
export class MemoryCredentialStore implements CredentialStore {
  readonly name = 'memory';
  readonly #values = new Map<string, string>();
  async available(): Promise<boolean> {
    return true;
  }
  async get(account: string): Promise<string | undefined> {
    return this.#values.get(account);
  }
  async set(account: string, secret: string): Promise<void> {
    this.#values.set(account, secret);
  }
  async delete(account: string): Promise<boolean> {
    return this.#values.delete(account);
  }
}

export interface ResolvedCredential {
  value: string;
  /** Where it came from, for `zest doctor` (never the value). */
  source: `env:${string}` | 'keyring';
}

/**
 * Looks up a provider's key: its environment variable first (explicit and
 * per-process), then the credential store. Every key found is registered with
 * the redactor before it is returned.
 */
export async function resolveCredential(
  providerId: string,
  provider: ProviderConfig,
  ctx: PlatformContext,
  store: CredentialStore | undefined,
): Promise<ResolvedCredential | undefined> {
  if (provider.apiKeyEnv) {
    const value = getEnv(ctx, provider.apiKeyEnv);
    if (value) {
      redactor.addSecret(value);
      return { value, source: `env:${provider.apiKeyEnv}` };
    }
  }
  const stored = await store?.get(providerId);
  if (stored) {
    redactor.addSecret(stored);
    return { value: stored, source: 'keyring' };
  }
  return undefined;
}

/** Resolves header values of the form `env:NAME`; registers them as secrets. */
export function resolveHeaders(headers: Record<string, string> | undefined, ctx: PlatformContext): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(headers ?? {})) {
    if (raw.startsWith('env:')) {
      const value = getEnv(ctx, raw.slice(4));
      if (value === undefined) continue;
      redactor.addSecret(value);
      out[name] = value;
    } else {
      out[name] = raw;
    }
  }
  return out;
}

const unavailableHint =
  'The OS credential store is not available here. Set the provider\'s environment variable instead (for example OPENAI_API_KEY).';

function unavailableError(): ZestError {
  return new ZestError('unsupported', 'The OS credential store is not available.', { hint: unavailableHint });
}
