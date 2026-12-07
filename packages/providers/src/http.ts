import { ZestError, combineSignals, deadline, isAbortError, parseRetryAfter, retry, type RetryPolicy } from '@zest/core';

/**
 * Shared HTTP plumbing for fetch-based adapters: timeouts, cancellation,
 * documented retry policies, status → ZestError mapping, and SSE parsing.
 */

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  /**
   * Per-attempt timeout. For ordinary requests it covers the whole exchange;
   * with `streaming` it covers only the wait for response headers (use the
   * SSE parser's idle timeout for the body).
   */
  timeoutMs?: number;
  streaming?: boolean;
  retryPolicy?: RetryPolicy;
  /** Decides whether a failed attempt should be retried. Default: `defaultShouldRetry`. */
  shouldRetry?: (error: unknown) => { retry: boolean; delayMs?: number };
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
  /** Maps a non-2xx response to an error. */
  toError: (response: Response, body: string) => ZestError;
  fetchImpl?: typeof fetch;
}

export class HttpStatusError extends ZestError {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(status: number, error: ZestError, retryAfterMs: number | undefined) {
    super(error.code, error.message, {
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export const NETWORK_RETRY_POLICY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 30_000, jitter: true };

/** Retries network failures, timeouts, and errors marked retryable (with their Retry-After). */
export function defaultShouldRetry(error: unknown): { retry: boolean; delayMs?: number } {
  if (error instanceof HttpStatusError) {
    return error.retryAfterMs === undefined ? { retry: error.retryable } : { retry: error.retryable, delayMs: error.retryAfterMs };
  }
  if (error instanceof ZestError) return { retry: error.retryable };
  return { retry: true }; // fetch network failures are TypeErrors
}

/** Performs a request and returns the successful response (body unread). */
export async function httpRequest(url: string, options: HttpRequestOptions): Promise<Response> {
  const doFetch = options.fetchImpl ?? fetch;
  return retry(
    async () => {
      const limit = options.timeoutMs ? deadline(options.timeoutMs, options.signal, 'The request') : undefined;
      const signal = limit ? limit.signal : combineSignals(options.signal);
      let response: Response;
      try {
        response = await doFetch(url, {
          method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
          headers: {
            ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...options.headers,
          },
          body: options.body === undefined ? null : JSON.stringify(options.body),
          signal,
        });
      } catch (error) {
        throw mapFetchFailure(error, signal, url);
      }
      if (response.ok) {
        if (options.streaming) limit?.clear();
        return response;
      }
      const text = await response.text().catch(() => '');
      const mapped = options.toError(response, text);
      throw new HttpStatusError(response.status, mapped, parseRetryAfter(response.headers.get('retry-after')));
    },
    {
      ...(options.retryPolicy ? { policy: options.retryPolicy } : { policy: NETWORK_RETRY_POLICY }),
      ...(options.signal ? { signal: options.signal } : {}),
      shouldRetry: (error) => (options.shouldRetry ?? defaultShouldRetry)(error),
      onRetry: ({ error, attempt, delayMs }) =>
        options.onRetry?.({ attempt, delayMs, reason: error instanceof Error ? error.message : String(error) }),
    },
  );
}

function mapFetchFailure(error: unknown, signal: AbortSignal, url: string): ZestError {
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    if (reason instanceof ZestError) return reason;
    return new ZestError('cancelled', 'The request was cancelled.', { cause: error });
  }
  if (isAbortError(error)) return new ZestError('cancelled', 'The request was cancelled.', { cause: error });
  const host = safeHost(url);
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  return new ZestError('provider_unavailable', `Could not reach ${host}${cause?.code ? ` (${cause.code})` : ''}.`, {
    retryable: true,
    cause: error,
    hint: 'Check your network connection and the provider base URL.',
  });
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the provider';
  }
}

/** Generic status mapping for providers without a documented error format. */
export function genericStatusError(provider: string, status: number, message: string): ZestError {
  const msg = message ? `${provider}: ${message}` : `${provider} answered HTTP ${status}.`;
  if (status === 401 || status === 403) return new ZestError('auth_failed', msg, { hint: `Check the ${provider} API key.` });
  if (status === 404) return new ZestError('not_found', msg);
  if (status === 408) return new ZestError('timeout', msg, { retryable: true });
  if (status === 413 || status === 400 || status === 422) return new ZestError('invalid_request', msg);
  if (status === 429) return new ZestError('rate_limited', msg, { retryable: true });
  if (status === 529 || status === 503 || status === 502 || status === 504) return new ZestError('provider_unavailable', msg, { retryable: true });
  if (status >= 500) return new ZestError('provider_error', msg, { retryable: true });
  return new ZestError('provider_error', msg);
}

/** Extracts a human message from common JSON error bodies (`{error:{message}}`, `{message}`, `[{error:…}]`). */
export function errorMessageFromBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const obj = first as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof obj?.error === 'string') return obj.error;
    if (typeof obj?.error?.message === 'string') return obj.error.message;
    if (typeof obj?.message === 'string') return obj.message;
  } catch {
    // not JSON
  }
  return body.slice(0, 300).trim();
}

export interface SseEvent {
  event: string | undefined;
  data: string;
}

/**
 * Parses a text/event-stream body (WHATWG rules: `data:` lines join with \n,
 * a blank line ends an event, `:` lines are comments). Handles chunks split
 * anywhere, including inside multi-byte characters and CRLF pairs.
 */
/**
 * How long a model stream may go without sending a byte. Reasoning models can
 * think for minutes before the first token, so this is generous.
 */
export const STREAM_IDLE_MS = 5 * 60_000;

export interface SseOptions {
  /** Fail when no bytes arrive for this long. Default: no limit. */
  idleTimeoutMs?: number;
}

export async function* parseSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal, options: SseOptions = {}): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const read = options.idleTimeoutMs ? () => readWithIdleLimit(reader, options.idleTimeoutMs as number) : () => reader.read();
  let buffer = '';
  let data: string[] = [];
  let event: string | undefined;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = indexOfLineEnd(buffer)) !== -1) {
        let line = buffer.slice(0, newline);
        const isCrLf = buffer[newline] === '\r' && buffer[newline + 1] === '\n';
        buffer = buffer.slice(newline + (isCrLf ? 2 : 1));
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (data.length > 0) yield { event, data: data.join('\n') };
          data = [];
          event = undefined;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let val = colon === -1 ? '' : line.slice(colon + 1);
        if (val.startsWith(' ')) val = val.slice(1);
        if (field === 'data') data.push(val);
        else if (field === 'event') event = val;
      }
      if (done) break;
    }
    if (buffer.length > 0) {
      const line = buffer.replace(/\r$/, '');
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length > 0) yield { event, data: data.join('\n') };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  if (signal?.aborted) throw new ZestError('cancelled', 'The request was cancelled.');
}

/** Index of the next line terminator, treating a trailing lone \r as incomplete (it may be half of \r\n). */
function indexOfLineEnd(buffer: string): number {
  for (let i = 0; i < buffer.length; i++) {
    const c = buffer[i];
    if (c === '\n') return i;
    if (c === '\r') return i + 1 < buffer.length ? i : -1;
  }
  return -1;
}

async function readWithIdleLimit(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject before cancelling: cancelling resolves the pending read as "done",
      // which would otherwise win the race and end the stream as if it were complete.
      reject(new ZestError('timeout', `The response stream stalled: no data for ${Math.round(ms / 1000)} s.`, { retryable: true }));
      void reader.cancel().catch(() => undefined);
    }, ms);
  });
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}
