import type { Readable } from 'node:stream';
import { currentPlatformContext, detectTerminal, type PlatformContext, type TerminalCapabilities } from '@zest/core';

export interface OutputStream {
  write(text: string): void;
  readonly isTTY?: boolean;
}

export interface InputStream extends Readable {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

/**
 * Everything the CLI touches outside itself, injectable so commands run
 * in-process in tests. stdout carries results (text or JSON); stderr carries
 * progress, prompts, warnings and errors.
 */
export interface CliIO {
  stdout: OutputStream;
  stderr: OutputStream;
  stdin: InputStream;
  ctx: PlatformContext;
  cwd: string;
  /** Capabilities of the terminal behind stdout. */
  stdoutTerminal: TerminalCapabilities;
  /** Capabilities of the terminal behind stderr (progress and prompts). */
  stderrTerminal: TerminalCapabilities;
  /** Registers an interrupt (Ctrl+C / SIGINT, SIGTERM) handler; returns its remover. */
  onInterrupt(handler: () => void): () => void;
  /** Ends the process at once (second Ctrl+C). */
  forceExit(code: number): void;
}

export function nodeIO(): CliIO {
  const ctx = currentPlatformContext();
  const streams = (out: NodeJS.WriteStream) => ({
    stdoutIsTTY: Boolean(out.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    columns: out.columns,
    rows: out.rows,
  });
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    ctx,
    cwd: process.cwd(),
    stdoutTerminal: detectTerminal(ctx, streams(process.stdout)),
    stderrTerminal: detectTerminal(ctx, streams(process.stderr)),
    onInterrupt(handler) {
      process.on('SIGINT', handler);
      process.on('SIGTERM', handler);
      return () => {
        process.off('SIGINT', handler);
        process.off('SIGTERM', handler);
      };
    },
    forceExit(code) {
      process.exit(code);
    },
  };
}
