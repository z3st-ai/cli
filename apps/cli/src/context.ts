import path from 'node:path';
import {
  KeyringCredentialStore,
  TrustStore,
  loadConfig,
  type CredentialStore,
  type LoadedConfig,
  type ZestConfig,
} from '@zest/config';
import { FileLogSink, Logger, ZestError, getEnv, isCI, redactor, resolveAppDirs, type PlatformContext } from '@zest/core';
import { findWorkspaceRoot } from '@zest/workspace';
import { cliConfigLayer, type GlobalOptions } from './globals.js';
import type { CliIO } from './io.js';
import { createStyle, type Style } from './style.js';

/** What every command starts from: where it runs, the merged configuration, and how to talk to the user. */
export interface BaseContext {
  io: CliIO;
  globals: GlobalOptions;
  ctx: PlatformContext;
  /** The directory the command was started in (after --cwd). */
  cwd: string;
  /** The workspace root: the nearest folder with .zest/ or .git/, else cwd. */
  root: string;
  trusted: boolean;
  loaded: LoadedConfig;
  config: ZestConfig;
  credentials: CredentialStore;
  trustStore: TrustStore;
  /** Prompts are possible: stdin and stderr are terminals, not CI, no --non-interactive. */
  interactive: boolean;
  /** Styling for stderr. */
  err: Style;
  /** Styling for stdout. */
  out: Style;
  logger: Logger;
  /** Progress on stderr (silent with --quiet). */
  info(line: string): void;
  /** Warnings on stderr (shown even with --quiet). */
  warn(line: string): void;
}

/** ZEST_CREDENTIAL_STORE=none: environment variables only (containers, CI, tests). */
class NoCredentialStore implements CredentialStore {
  readonly name = 'none';
  async available(): Promise<boolean> {
    return false;
  }
  unavailableReason(): string {
    return 'turned off by ZEST_CREDENTIAL_STORE=none';
  }
  async get(): Promise<string | undefined> {
    return undefined;
  }
  async set(): Promise<void> {
    throw new ZestError('unsupported', 'The credential store is turned off (ZEST_CREDENTIAL_STORE=none).', {
      hint: "Unset ZEST_CREDENTIAL_STORE to use the OS credential store, or set the provider's environment variable.",
    });
  }
  async delete(): Promise<boolean> {
    return false;
  }
}

/** The OS credential store, unless ZEST_CREDENTIAL_STORE=none. */
export function credentialStore(ctx: PlatformContext): CredentialStore {
  return getEnv(ctx, 'ZEST_CREDENTIAL_STORE') === 'none' ? new NoCredentialStore() : new KeyringCredentialStore();
}

export function isInteractive(io: CliIO, globals: GlobalOptions): boolean {
  return !globals.nonInteractive && io.stderrTerminal.isInteractive && Boolean(io.stderr.isTTY) && !isCI(io.ctx.env);
}

/** Styles and progress output only; no configuration (used before or without a workspace). */
export function streams(io: CliIO, globals: GlobalOptions): Pick<BaseContext, 'err' | 'out' | 'info' | 'warn'> {
  const noColor = globals.color === false;
  const err = createStyle(noColor ? 0 : io.stderrTerminal.colorLevel, io.stderrTerminal.unicode);
  const out = createStyle(noColor ? 0 : io.stdoutTerminal.colorLevel, io.stdoutTerminal.unicode);
  return {
    err,
    out,
    info: (line) => {
      if (!globals.quiet) io.stderr.write(`${redactor.redact(line)}\n`);
    },
    warn: (line) => io.stderr.write(`${err.yellow(`${err.glyph.warn} ${redactor.redact(line)}`)}\n`),
  };
}

export async function loadBase(io: CliIO, globals: GlobalOptions): Promise<BaseContext> {
  const ctx = io.ctx;
  const cwd = path.resolve(io.cwd, globals.cwd ?? '.');
  const root = await findWorkspaceRoot(cwd);
  const trustStore = new TrustStore(ctx);
  const trusted = await trustStore.isTrusted(root);
  const cli = cliConfigLayer(globals);
  const loaded = await loadConfig({ ctx, workspaceRoot: root, workspaceTrusted: trusted, ...(cli ? { cli } : {}) });
  const s = streams(io, globals);
  for (const w of loaded.warnings) s.warn(w);
  const logFile = path.join(resolveAppDirs(ctx).logs, 'zest.log');
  const logger = new Logger({ sinks: [new FileLogSink(logFile)], level: loaded.config.logging.level, bindings: { pid: process.pid } });
  return {
    io,
    globals,
    ctx,
    cwd,
    root,
    trusted,
    loaded,
    config: loaded.config,
    credentials: credentialStore(ctx),
    trustStore,
    interactive: isInteractive(io, globals),
    logger,
    ...s,
  };
}
