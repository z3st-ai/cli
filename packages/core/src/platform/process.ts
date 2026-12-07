import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ZestError } from '../errors.js';
import { currentPlatformContext, type Env, type PlatformContext } from './env.js';
import { resolveShell, shellInvocation, type ShellInfo } from './shell.js';

export interface SpawnOptions {
  cwd?: string;
  env?: Env;
  /** Kill the process tree after this many milliseconds. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Bytes kept per stream; the rest is counted but dropped. Default 1 MiB. */
  maxOutputBytes?: number;
  stdin?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  windowsVerbatimArguments?: boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  /** True when either stream exceeded `maxOutputBytes`. */
  truncated: boolean;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT = 1024 * 1024;
const KILL_GRACE_MS = 2000;

/** Children Zest started, so they can be cleaned up on exit. */
class ProcessRegistry {
  readonly #children = new Set<ChildProcess>();
  #hooked = false;

  add(child: ChildProcess): void {
    this.#children.add(child);
    child.once('exit', () => this.#children.delete(child));
    this.#hook();
  }

  get size(): number {
    return this.#children.size;
  }

  /** Kills every tracked child tree synchronously. Safe to call from an exit handler. */
  killAll(): void {
    for (const child of this.#children) {
      if (child.pid !== undefined) killTreeSync(child.pid);
    }
    this.#children.clear();
  }

  #hook(): void {
    if (this.#hooked) return;
    this.#hooked = true;
    process.once('exit', () => this.killAll());
  }
}

export const processRegistry = new ProcessRegistry();

/**
 * Spawns a program directly (no shell). On POSIX the child leads its own
 * process group so the whole tree can be killed; on Windows trees are killed
 * with `taskkill /T`.
 */
export function spawnProcess(file: string, args: readonly string[], options: SpawnOptions = {}): Promise<ProcessResult> {
  const started = Date.now();
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const isWin = process.platform === 'win32';

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve(emptyResult({ cancelled: true, durationMs: 0 }));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env ? { ...options.env } : process.env,
        stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: !isWin,
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
      });
    } catch (error) {
      reject(new ZestError('tool_failed', `Could not start ${file}: ${(error as Error).message}`, { cause: error }));
      return;
    }
    processRegistry.add(child);

    const out = new BoundedBuffer(maxBytes);
    const err = new BoundedBuffer(maxBytes);
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const stop = (): void => {
      if (child.pid !== undefined && child.exitCode === null) void killTree(child.pid);
    };
    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeoutMs)
        : undefined;
    const onAbort = (): void => {
      cancelled = true;
      stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out.push(chunk);
      options.onStdout?.(chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      err.push(chunk);
      options.onStderr?.(chunk);
    });
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.stdin);
    }

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        signal,
        stdout: out.text,
        stderr: err.text,
        timedOut,
        cancelled,
        truncated: out.truncated || err.truncated,
        durationMs: Date.now() - started,
      });
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const hint = error.code === 'ENOENT' ? `Is "${file}" installed and on PATH?` : undefined;
      reject(new ZestError('tool_failed', `Could not start ${file}: ${error.message}`, { cause: error, ...(hint ? { hint } : {}) }));
    });
    child.once('close', finish);
  });
}

/** Runs a command line through the resolved platform shell (see `resolveShell`). */
export function runShellCommand(
  command: string,
  options: SpawnOptions & { shell?: ShellInfo; ctx?: PlatformContext } = {},
): Promise<ProcessResult> {
  const shell = options.shell ?? resolveShell(options.ctx ?? currentPlatformContext());
  const inv = shellInvocation(shell, command);
  return spawnProcess(inv.file, inv.args, { ...options, windowsVerbatimArguments: inv.windowsVerbatimArguments });
}

export interface RunningProcess {
  readonly pid: number;
  /** Resolves when the process exits (never rejects). */
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  /** The last output lines (both streams), for error messages. */
  tail(lines?: number): string;
  /** Kills the process tree and waits for the exit. */
  stop(): Promise<void>;
}

/**
 * Starts a long-running process (a dev server) in its own process group (POSIX)
 * so the whole tree can be stopped, and tracks it for cleanup on exit.
 */
export function startProcess(
  file: string,
  args: readonly string[],
  options: Pick<SpawnOptions, 'cwd' | 'env' | 'windowsVerbatimArguments'> & { onOutput?: (chunk: string) => void } = {},
): RunningProcess {
  const isWin = process.platform === 'win32';
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env ? { ...options.env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWin,
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
    });
  } catch (error) {
    throw new ZestError('tool_failed', `Could not start ${file}: ${(error as Error).message}`, { cause: error });
  }
  processRegistry.add(child);
  const recent: string[] = [];
  const onData = (chunk: string): void => {
    for (const line of chunk.split(/\r?\n/)) if (line.trim()) recent.push(line);
    if (recent.length > 200) recent.splice(0, recent.length - 200);
    options.onOutput?.(chunk);
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', (error) => {
      onData(`Could not start ${file}: ${error.message}`);
      resolve({ exitCode: null, signal: null });
    });
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    pid: child.pid ?? -1,
    exited,
    tail: (lines = 20) => recent.slice(-lines).join('\n'),
    stop: async () => {
      // Signal the whole group even if the shell already exited: its children may still run.
      if (child.pid !== undefined) await killTree(child.pid);
      // A process that left the group can keep the pipes open; do not wait on it forever.
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000).unref())]);
    },
  };
}

/** `startProcess` through the platform shell. */
export function startShellCommand(
  command: string,
  options: Parameters<typeof startProcess>[2] & { shell?: ShellInfo; ctx?: PlatformContext } = {},
): RunningProcess {
  const shell = options.shell ?? resolveShell(options.ctx ?? currentPlatformContext());
  const inv = shellInvocation(shell, command);
  return startProcess(inv.file, inv.args, { ...options, windowsVerbatimArguments: inv.windowsVerbatimArguments });
}

/**
 * Terminates a process and all of its descendants. POSIX: SIGTERM to the
 * process group, then SIGKILL after a grace period. Windows: `taskkill /T /F`.
 */
export async function killTree(pid: number, graceMs: number = KILL_GRACE_MS): Promise<void> {
  if (process.platform === 'win32') {
    killTreeSync(pid);
    return;
  }
  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isAlive(-pid) && !isAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  signalGroup(pid, 'SIGKILL');
}

export function killTreeSync(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  signalGroup(pid, 'SIGKILL');
}

function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** True if a process (or, with a negative id on POSIX, a process group) exists. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

class BoundedBuffer {
  #chunks: string[] = [];
  #bytes = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(chunk: string): void {
    if (this.truncated) return;
    const size = Buffer.byteLength(chunk);
    if (this.#bytes + size > this.max) {
      const room = this.max - this.#bytes;
      if (room > 0) this.#chunks.push(Buffer.from(chunk).subarray(0, room).toString('utf8'));
      this.truncated = true;
      this.#bytes = this.max;
      return;
    }
    this.#chunks.push(chunk);
    this.#bytes += size;
  }
  get text(): string {
    return this.#chunks.join('');
  }
}

function emptyResult(partial: Partial<ProcessResult>): ProcessResult {
  return {
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    cancelled: false,
    truncated: false,
    durationMs: 0,
    ...partial,
  };
}
