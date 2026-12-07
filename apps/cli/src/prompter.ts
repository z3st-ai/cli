import { createInterface } from 'node:readline';
import { redactor } from '@zest/core';
import type { PermissionPrompt, Prompter, UserAnswer } from '@zest/permissions';
import type { CliIO } from './io.js';
import type { Style } from './style.js';

/** Hint added to every refusal in a run that cannot ask (non-interactive runs never block). */
export const NON_INTERACTIVE_HINT =
  'This run cannot ask for approval (non-interactive). Run Zest in a terminal to approve it, or choose a mode up front: --permission-mode workspace-auto (with permissions.allowCommands for commands) or --permission-mode unrestricted.';

function describe(prompt: PermissionPrompt): string {
  const c = prompt.check;
  const lines = [`${c.effect}: ${c.summary}`];
  if (c.command) lines.push(`command: ${c.command}`);
  if (c.url) lines.push(`url: ${c.url}`);
  for (const p of c.paths ?? []) lines.push(`${p.inside ? 'path' : 'outside the workspace'}: ${p.path}`);
  lines.push(`why: ${prompt.reason}`);
  return lines.map((l) => redactor.redact(l)).join('\n  ');
}

/** Reads one line from the terminal; resolves undefined when the input ends or the signal aborts. */
function question(io: CliIO, text: string, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: io.stdin, output: io.stderr as NodeJS.WritableStream, terminal: Boolean(io.stdin.isTTY) });
    let done = false;
    const finish = (value: string | undefined): void => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      rl.close();
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    if (signal?.aborted) return finish(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    rl.on('close', () => finish(undefined));
    rl.question(text, (answer) => finish(answer));
  });
}

/**
 * Asks on the terminal (stderr), one question at a time even when tool calls
 * run in parallel. Anything but an explicit yes is a refusal; cancelling the
 * run answers "no".
 */
export function terminalPrompter(io: CliIO, style: Style): Prompter {
  let queue: Promise<unknown> = Promise.resolve();
  return (prompt, signal) => {
    const ask = async (): Promise<UserAnswer> => {
      if (signal?.aborted) return 'deny';
      const choices = prompt.grant ? `${style.bold('y')} yes once · ${style.bold('a')} yes for this session · ${style.bold('n')} no` : `${style.bold('y')} yes once · ${style.bold('n')} no`;
      io.stderr.write(`\n${style.yellow(`${style.glyph.warn} Zest wants to ${prompt.check.effect === 'execute' ? 'run a command' : `use the ${prompt.check.tool} tool`}`)}\n  ${describe(prompt)}\n  ${choices}\n`);
      for (;;) {
        const raw = await question(io, `${style.cyan(style.glyph.prompt)} `, signal);
        if (raw === undefined) return 'deny';
        const a = raw.trim().toLowerCase();
        if (a === 'y' || a === 'yes') return 'allow_once';
        if ((a === 'a' || a === 'always') && prompt.grant) return 'allow_session';
        if (a === 'n' || a === 'no' || a === '') return 'deny';
        io.stderr.write(`  ${style.dim(prompt.grant ? 'Answer y, a or n.' : 'Answer y or n.')}\n`);
      }
    };
    const next = queue.then(ask, ask);
    queue = next.catch(() => undefined);
    return next;
  };
}

/** Reads a secret: hidden when stdin is a terminal, otherwise the first line of piped input. */
export async function readSecret(io: CliIO, label: string, style: Style): Promise<string> {
  const stdin = io.stdin;
  if (!stdin.isTTY || !stdin.setRawMode) {
    let data = '';
    for await (const chunk of stdin) data += String(chunk);
    return data.split(/\r?\n/)[0]?.trim() ?? '';
  }
  io.stderr.write(`${style.cyan(style.glyph.prompt)} ${label}: `);
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode!(true);
    stdin.resume();
    const done = (result: string): void => {
      stdin.off('data', onData);
      stdin.setRawMode!(false);
      stdin.pause();
      io.stderr.write('\n');
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return done(value.trim());
        if (ch === '\u0003') return done('');
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}
