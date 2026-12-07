import { sleep, throwIfAborted } from './abort.js';

export interface RetryPolicy {
  /** Total attempts including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Full jitter in [0.5, 1] × delay when true. */
  jitter: boolean;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  jitter: true,
};

export interface RetryDecision {
  retry: boolean;
  /** Server-mandated delay (for example from Retry-After); overrides backoff. */
  delayMs?: number;
}

export interface RetryOptions {
  policy?: RetryPolicy;
  signal?: AbortSignal;
  shouldRetry: (error: unknown, attempt: number) => RetryDecision;
  onRetry?: (info: { error: unknown; attempt: number; delayMs: number }) => void;
  random?: () => number;
}

/** Exponential backoff: base × 2^(attempt-1), capped, optionally jittered. */
export function backoffDelay(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return policy.jitter ? Math.round(raw * (0.5 + random() * 0.5)) : raw;
}

/**
 * Runs `fn` until it succeeds, `shouldRetry` says stop, attempts run out, or
 * the signal aborts. `attempt` passed to `fn` starts at 1.
 */
export async function retry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const policy = options.policy ?? DEFAULT_RETRY_POLICY;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(options.signal);
    try {
      return await fn(attempt);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const decision = options.shouldRetry(error, attempt);
      if (!decision.retry || attempt >= policy.maxAttempts) throw error;
      const delayMs = Math.min(
        policy.maxDelayMs,
        decision.delayMs ?? backoffDelay(attempt, policy, options.random),
      );
      options.onRetry?.({ error, attempt, delayMs });
      await sleep(delayMs, options.signal);
    }
  }
}

/**
 * Parses an HTTP Retry-After value (delta-seconds or HTTP-date) into
 * milliseconds. Returns undefined when absent or unparseable.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}
