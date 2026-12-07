// Runs a command-line tool from the release scripts on every platform.
// On Windows, npm and installed package shims are .cmd files, which Node runs
// only through a shell (cmd.exe); arguments are then quoted here. Every
// argument the release scripts pass is their own (fixed flags, paths they
// created), never untrusted input.
import { spawnSync } from 'node:child_process';

const win = process.platform === 'win32';
const quote = (a) => (/[\s&()^|<>"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);

/**
 * @param {string} command a program name; on Windows, `cmd: true` adds ".cmd" and runs it through the shell
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions & { cmd?: boolean }} options
 */
export function runTool(command, args, options = {}) {
  const { cmd = false, ...rest } = options;
  const shell = win && cmd;
  const r = spawnSync(shell ? `${command}.cmd` : command, shell ? args.map(quote) : args, { encoding: 'utf8', ...rest, shell });
  if (r.error) throw r.error;
  return r;
}

/** Like runTool, but streams output and throws when the tool fails. */
export function mustRun(command, args, options = {}) {
  const r = runTool(command, args, { stdio: 'inherit', ...options });
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${r.status ?? r.signal}.`);
  return r;
}
