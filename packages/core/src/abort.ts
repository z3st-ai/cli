import { ZestError } from './errors.js';

/** Throws a `cancelled` ZestError if the signal has fired. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelledError(signal);
}

export function cancelledError(signal?: AbortSignal): ZestError {
  const reason: unknown = signal?.reason;
  if (reason instanceof ZestError) return reason;
  return new ZestError('cancelled', 'The operation was cancelled.', reason === undefined ? {} : { cause: reason });
}

/** Resolves after `ms`, or rejects with a `cancelled` error when the signal fires. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelledError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Combines optional signals; the result aborts when any input aborts. */
export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return new AbortController().signal;
  if (present.length === 1) return present[0] as AbortSignal;
  return AbortSignal.any(present);
}

/**
 * A signal that aborts after `ms` with a `timeout` ZestError as its reason,
 * or when `parent` aborts (keeping the parent's reason). Built on
 * `AbortSignal.any`, which holds its sources weakly, so calling this for every
 * request never piles listeners onto a long-lived parent signal.
 */
export function timeoutSignal(ms: number, parent?: AbortSignal, what = 'The operation'): AbortSignal {
  return deadline(ms, parent, what).signal;
}

export interface Deadline {
  signal: AbortSignal;
  /** Stops the timer; the signal still follows the parent. */
  clear(): void;
}

/** Like `timeoutSignal`, but the timer can be stopped (for example once a stream's headers arrive). */
export function deadline(ms: number, parent?: AbortSignal, what = 'The operation'): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new ZestError('timeout', `${what} timed out after ${formatDuration(ms)}.`, { retryable: true }));
  }, ms);
  timer.unref?.();
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s % 1 === 0 ? s : s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return rest === 0 ? `${m} min` : `${m} min ${rest} s`;
}
