import { Command, CommanderError } from 'commander';
import { EXIT_CODES, exitCodeFor, redactor, toZestError } from '@zest/core';
import { registerDesignCommands } from './commands/design.js';
import { registerMcpCommands } from './commands/mcp.js';
import { registerPageCommands } from './commands/page.js';
import { registerSessionCommands } from './commands/sessions.js';
import { registerSetupCommands } from './commands/setup.js';
import { loadBase, streams, type BaseContext } from './context.js';
import { addGlobalOptions, type GlobalOptions } from './globals.js';
import type { CliIO } from './io.js';
import { canRunInteractive } from './interactive-check.js';
import { EXIT_CODE_HELP, type CommandResult } from './output.js';
import { VERSION } from './version.js';

export type Positional = Array<string | string[] | undefined>;
export type Options = Record<string, unknown>;

/** How commands plug in: `action` loads the configuration first; `raw` does not (doctor, init, update). */
export interface App {
  io: CliIO;
  action(fn: (base: BaseContext, args: Positional, opts: Options) => Promise<CommandResult>): (...args: unknown[]) => Promise<void>;
  raw(fn: (io: CliIO, globals: GlobalOptions, args: Positional, opts: Options) => Promise<CommandResult>): (...args: unknown[]) => Promise<void>;
}

const EXAMPLES = `Examples:
  zest design "A landing page for a family bakery" --non-interactive
  zest critique ./src --json
  zest refine "Larger headline on mobile"
  zest screenshot dist/index.html --viewport desktop,mobile
  zest doctor --live`;

interface State {
  result?: CommandResult;
  globals?: GlobalOptions;
}

export function createProgram(io: CliIO, state: State): Command {
  const program = new Command('zest');
  program
    .description('Zest: the open, design-native agent harness. Generates, renders, evaluates and refines frontend designs in your project, with any model.')
    .version(VERSION, '-v, --version', 'print the version')
    .helpOption('-h, --help', 'show help')
    .helpCommand('help [command]', 'show help for a command')
    .showSuggestionAfterError(true)
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout.write(s),
      writeErr: (s) => io.stderr.write(s),
      outputError: (s, write) => write(streams(io, {}).err.red(s)),
      getOutHelpWidth: () => io.stdoutTerminal.columns,
      getErrHelpWidth: () => io.stderrTerminal.columns,
      getOutHasColors: () => io.stdoutTerminal.colorLevel > 0,
      getErrHasColors: () => io.stderrTerminal.colorLevel > 0,
    })
    .addHelpText('after', `\n${EXAMPLES}\n\n${EXIT_CODE_HELP}\n`);
  addGlobalOptions(program);

  const split = (args: unknown[]): { positional: Positional; opts: Options; command: Command } => {
    const command = args[args.length - 1] as Command;
    return { positional: args.slice(0, -2) as Positional, opts: (args[args.length - 2] ?? {}) as Options, command };
  };
  const app: App = {
    io,
    action: (fn) => async (...args) => {
      const { positional, opts, command } = split(args);
      const globals = command.optsWithGlobals<GlobalOptions>();
      state.globals = globals;
      const base = await loadBase(io, globals);
      try {
        state.result = await fn(base, positional, opts);
      } finally {
        base.logger.close();
      }
    },
    raw: (fn) => async (...args) => {
      const { positional, opts, command } = split(args);
      const globals = command.optsWithGlobals<GlobalOptions>();
      state.globals = globals;
      state.result = await fn(io, globals, positional, opts);
    },
  };
  registerDesignCommands(program, app);
  registerPageCommands(program, app);
  registerSessionCommands(program, app);
  registerSetupCommands(program, app);
  registerMcpCommands(program, app);
  return program;
}

function printResult(io: CliIO, result: CommandResult, json: boolean): void {
  if (json) {
    if (result.json !== undefined) io.stdout.write(`${redactor.redact(JSON.stringify(result.json, null, 2))}\n`);
  } else if (result.text) {
    io.stdout.write(`${redactor.redact(result.text.replace(/\n+$/, ''))}\n`);
  }
}

function printError(io: CliIO, error: unknown, globals: GlobalOptions): number {
  const z = toZestError(error);
  const s = streams(io, globals);
  io.stderr.write(`${s.err.red(`${s.err.glyph.cross} ${redactor.redact(z.message)}`)}\n${z.hint ? `  ${redactor.redact(z.hint)}\n` : ''}`);
  if (globals.json) {
    io.stdout.write(`${redactor.redact(JSON.stringify({ error: { code: z.code, message: z.message, ...(z.hint ? { hint: z.hint } : {}) } }, null, 2))}\n`);
  }
  return exitCodeFor(z);
}

/**
 * Bare `zest`, or `zest` with global options only (`zest --cwd site --model …`):
 * the global options for the interactive interface. Undefined when a command
 * (or anything else) is on the command line.
 */
async function interactiveRequest(argv: readonly string[], io: CliIO): Promise<GlobalOptions | undefined> {
  if (argv.some((a) => a === '-h' || a === '--help' || a === '-v' || a === '--version')) return undefined;
  if (argv.length === 0) return {};
  const probe = createProgram(io, {});
  // Silent: the full parse reports errors; the probe would print them a second time.
  probe.configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} });
  try {
    const { operands, unknown } = probe.parseOptions([...argv]);
    return operands.length === 0 && unknown.length === 0 ? probe.opts<GlobalOptions>() : undefined;
  } catch {
    // Invalid option values: the full parse reports them.
    return undefined;
  }
}

/** Runs the CLI with user arguments (no `node` and script path) and returns the exit code. */
export async function main(argv: readonly string[], io: CliIO): Promise<number> {
  const state: State = {};
  const program = createProgram(io, state);
  const interactive = await interactiveRequest(argv, io);
  if (interactive) {
    if (!canRunInteractive(io, interactive)) {
      // No terminal to draw on (a pipe, CI, --json): show what Zest can do instead.
      program.outputHelp();
      return EXIT_CODES.success;
    }
    try {
      // Loaded only here: the other commands never pay for React and Ink.
      const { startInteractive } = await import('./interactive.js');
      const result = await startInteractive(io, interactive);
      return result.exitCode ?? EXIT_CODES.success;
    } catch (error) {
      return printError(io, error, interactive);
    }
  }
  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version' || error.code === 'commander.help') return EXIT_CODES.success;
      // Commander has already printed the message on stderr.
      if (state.globals?.json || argv.includes('--json')) {
        io.stdout.write(`${JSON.stringify({ error: { code: 'usage', message: error.message.replace(/^error: /, '') } }, null, 2)}\n`);
      }
      return EXIT_CODES.usage;
    }
    return printError(io, error, state.globals ?? { ...(argv.includes('--json') ? { json: true } : {}) });
  }
  if (!state.result) return EXIT_CODES.success;
  printResult(io, state.result, Boolean(state.globals?.json));
  return state.result.exitCode ?? EXIT_CODES.success;
}
