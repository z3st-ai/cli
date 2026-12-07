/**
 * Errors with stable codes. Callers branch on `code`, never on `message`.
 * CLI exit codes are derived from codes (see `exitCodeFor`).
 */

export const ERROR_CODES = [
  'usage',
  'config_invalid',
  'credentials_missing',
  'auth_failed',
  'permission_denied',
  'workspace_boundary',
  'budget_exceeded',
  'provider_error',
  'provider_unavailable',
  'rate_limited',
  'insufficient_funds',
  'invalid_request',
  'content_refused',
  'not_found',
  'conflict',
  'timeout',
  'cancelled',
  'browser_unavailable',
  'tool_failed',
  'io_error',
  'acceptance_failed',
  'unsupported',
  'internal',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ZestErrorOptions {
  /** A short, actionable next step for the user. */
  hint?: string;
  /** Whether repeating the same operation might succeed. */
  retryable?: boolean;
  /** Structured, non-secret context (already safe to log). */
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class ZestError extends Error {
  override readonly name = 'ZestError';
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options: ZestErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint === undefined ? {} : { hint: this.hint }),
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isZestError(value: unknown): value is ZestError {
  return value instanceof ZestError;
}

/** True for the DOMException/Error produced by an aborted AbortSignal. */
export function isAbortError(value: unknown): boolean {
  if (value instanceof ZestError) return value.code === 'cancelled';
  if (typeof value !== 'object' || value === null) return false;
  const name = (value as { name?: unknown }).name;
  return name === 'AbortError';
}

/** Normalizes anything thrown into a ZestError, preserving the original as `cause`. */
export function toZestError(value: unknown, fallbackCode: ErrorCode = 'internal'): ZestError {
  if (value instanceof ZestError) return value;
  if (isAbortError(value)) return new ZestError('cancelled', 'The operation was cancelled.', { cause: value });
  if (value instanceof Error) return new ZestError(fallbackCode, value.message, { cause: value });
  return new ZestError(fallbackCode, String(value));
}

/**
 * Process exit codes. Documented in docs/cli.md; stable across releases.
 *   0 success · 1 failure · 2 usage · 3 configuration · 4 credentials/auth
 *   5 permission denied · 6 budget exhausted · 7 provider error
 *   8 browser unavailable · 10 acceptance criteria not met · 130 cancelled
 */
export const EXIT_CODES = {
  success: 0,
  failure: 1,
  usage: 2,
  config: 3,
  auth: 4,
  permission: 5,
  budget: 6,
  provider: 7,
  browser: 8,
  acceptance: 10,
  cancelled: 130,
} as const;

export function exitCodeFor(error: unknown): number {
  const code = toZestError(error).code;
  switch (code) {
    case 'usage':
      return EXIT_CODES.usage;
    case 'config_invalid':
      return EXIT_CODES.config;
    case 'credentials_missing':
    case 'auth_failed':
      return EXIT_CODES.auth;
    case 'permission_denied':
    case 'workspace_boundary':
      return EXIT_CODES.permission;
    case 'budget_exceeded':
      return EXIT_CODES.budget;
    case 'provider_error':
    case 'provider_unavailable':
    case 'rate_limited':
    case 'insufficient_funds':
    case 'invalid_request':
    case 'content_refused':
      return EXIT_CODES.provider;
    case 'browser_unavailable':
      return EXIT_CODES.browser;
    case 'acceptance_failed':
      return EXIT_CODES.acceptance;
    case 'cancelled':
      return EXIT_CODES.cancelled;
    default:
      return EXIT_CODES.failure;
  }
}
