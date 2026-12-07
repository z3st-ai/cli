import { stat } from 'node:fs/promises';
import { z } from 'zod';
import { ZestError, runShellCommand, type Env } from '@zest/core';
import { defineTool } from './types.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

/** Removes credential variables (case-insensitively on Windows) from a child's environment. */
export function scrubbedEnv(env: Env, names: readonly string[], caseInsensitive: boolean): Record<string, string> {
  const drop = new Set(names.map((n) => (caseInsensitive ? n.toLowerCase() : n)));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (drop.has(caseInsensitive ? k.toLowerCase() : k)) continue;
    out[k] = v;
  }
  return out;
}

export const executeCommandTool = defineTool({
  name: 'execute_command',
  description:
    'Run a command in the platform shell (PowerShell or cmd on Windows, the POSIX shell elsewhere) inside the workspace, and return its exit code and output. ' +
    'Use it for builds, tests, linters and package scripts. Do not use it to start long-running servers; use start_preview. ' +
    'API keys configured for Zest are not available to the command.',
  readOnly: false,
  timeoutMs: (input: { timeoutMs?: number }) => (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) + 10_000,
  input: z.strictObject({
    command: z.string().min(1).max(8000),
    cwd: z.string().default('.').describe('Working folder, relative to the workspace root.'),
    timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional().describe(`Kill the command after this long. Default ${DEFAULT_TIMEOUT_MS / 1000} s.`),
  }),
  output: z.object({
    command: z.string(),
    cwd: z.string(),
    shell: z.string(),
    exitCode: z.number().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    durationMs: z.number(),
  }),
  async prepare(input, ctx) {
    const cwd = await ctx.workspace.resolveInside(input.cwd);
    if (!cwd.exists || !(await stat(cwd.real)).isDirectory()) throw new ZestError('invalid_request', `${input.cwd} is not a folder in the workspace.`);
    const where = cwd.relative === '.' ? '' : ` (in ${cwd.relative})`;
    return { checks: [{ effect: 'execute', summary: `Run \`${input.command}\`${where}`, command: input.command }], state: cwd };
  },
  async run(input, cwd, ctx) {
    const result = await runShellCommand(input.command, {
      shell: ctx.shell,
      cwd: cwd.real,
      env: scrubbedEnv(ctx.platform.env, ctx.scrubEnv, ctx.platform.platform === 'win32'),
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: ctx.signal,
      maxOutputBytes: 1024 * 1024,
      onStdout: (chunk) => ctx.progress(chunk),
      onStderr: (chunk) => ctx.progress(chunk),
    });
    if (result.cancelled) throw new ZestError('cancelled', 'The command was cancelled.');
    return {
      command: input.command,
      cwd: cwd.relative,
      shell: ctx.shell.kind,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      truncated: result.truncated,
      durationMs: result.durationMs,
    };
  },
  toModel(o) {
    const status = o.timedOut ? `timed out after ${Math.round(o.durationMs / 1000)} s (process tree killed)` : `exit code ${o.exitCode ?? 'none'}`;
    const parts = [`$ ${o.command}`, `[${status}, ${o.durationMs} ms, ${o.shell}]`];
    if (o.stdout.trim()) parts.push(`stdout:\n${o.stdout.trimEnd()}`);
    if (o.stderr.trim()) parts.push(`stderr:\n${o.stderr.trimEnd()}`);
    if (!o.stdout.trim() && !o.stderr.trim()) parts.push('(no output)');
    if (o.truncated) parts.push('[Output over 1 MiB was cut.]');
    return [{ type: 'text', text: parts.join('\n') }];
  },
});
