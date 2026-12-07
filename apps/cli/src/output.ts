import { ERROR_CODES, EXIT_CODES, ZestError, exitCodeFor, type ErrorCode } from '@zest/core';
import type { RunStatus } from '@zest/agent';

/** What a command hands back to `main`: the exit code and its result, as JSON (--json) or text. */
export interface CommandResult {
  exitCode?: number;
  /** Printed on stdout with --json. */
  json?: unknown;
  /** Printed on stdout otherwise. */
  text?: string;
}

export function errorCodeOf(code: string | undefined): ErrorCode {
  return code && (ERROR_CODES as readonly string[]).includes(code) ? (code as ErrorCode) : 'internal';
}

/** Exit codes for run outcomes; failures use the code of the error that stopped the run. */
export function exitCodeForRun(status: RunStatus, lastErrorCode?: string): number {
  switch (status) {
    case 'completed':
      return EXIT_CODES.success;
    case 'budget_exhausted':
      return EXIT_CODES.budget;
    case 'cancelled':
      return EXIT_CODES.cancelled;
    case 'refused':
      return EXIT_CODES.provider;
    case 'failed':
      return exitCodeFor(new ZestError(errorCodeOf(lastErrorCode), 'run failed'));
  }
}

/** The exit-code table shown in `zest --help`. */
export const EXIT_CODE_HELP = `Exit codes:
  0    success
  1    failure (see the error)
  2    usage: unknown command, bad option or argument
  3    configuration is invalid
  4    credentials missing or rejected
  5    permission denied, or outside the workspace
  6    a run budget was used up
  7    provider error (rate limit, refusal, invalid request, unavailable)
  8    no usable browser
  10   the design or page did not meet the acceptance criteria
  130  cancelled (Ctrl+C)`;
