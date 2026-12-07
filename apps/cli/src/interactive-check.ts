import { isCI } from '@zest/core';
import type { GlobalOptions } from './globals.js';
import type { CliIO } from './io.js';

/** Whether bare `zest` should open the interactive interface: a terminal on both ends, not CI, not --json or --non-interactive. */
export function canRunInteractive(io: CliIO, globals: GlobalOptions): boolean {
  return Boolean(io.stdin.isTTY) && Boolean(io.stdout.isTTY) && !isCI(io.ctx.env) && !globals.nonInteractive && !globals.json;
}
