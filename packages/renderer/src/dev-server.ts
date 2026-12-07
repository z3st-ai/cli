import { ZestError, sleep, startShellCommand, type Env, type RunningProcess, type ShellInfo } from '@zest/core';

export interface DevServer {
  url: string;
  command: string;
  pid: number;
  /** Recent output, for diagnosing a server that misbehaves. */
  tail(lines?: number): string;
  stop(): Promise<void>;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
}

export interface DevServerOptions {
  command: string;
  cwd: string;
  env: Env;
  shell: ShellInfo;
  /** Known URL (preview.url); otherwise detected from the server's output. */
  url?: string;
  startTimeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onOutput?: (chunk: string) => void;
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;
const URL_IN_OUTPUT = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[a-z0-9.-]+\.localhost)(?::\d{2,5})?(?:\/[^\s'")\]]*)?/i;

/** Finds the first local URL a dev server prints (Vite, Next.js, Astro, webpack, …). */
export function detectServerUrl(output: string): string | undefined {
  const m = URL_IN_OUTPUT.exec(output.replace(ANSI, ''));
  if (!m) return undefined;
  return m[0].replace('://0.0.0.0', '://127.0.0.1').replace('://[::]', '://127.0.0.1').replace(/[.,;:]+$/, '');
}

/**
 * Starts the project's own dev-server command, waits until it answers HTTP,
 * and returns a handle that stops the whole process tree.
 */
export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
  const timeoutMs = options.startTimeoutMs ?? 90_000;
  let output = '';
  let detected: string | undefined = options.url;
  const proc: RunningProcess = startShellCommand(options.command, {
    shell: options.shell,
    cwd: options.cwd,
    // Keep dev servers from opening a browser window of their own.
    env: { ...options.env, BROWSER: 'none', OPEN_BROWSER: 'false' },
    onOutput: (chunk) => {
      options.onOutput?.(chunk);
      if (detected) return;
      output = (output + chunk).slice(-20_000);
      detected = detectServerUrl(output);
    },
  });
  let exitedEarly: { exitCode: number | null } | undefined;
  void proc.exited.then((r) => {
    exitedEarly = r;
  });

  const started = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    for (;;) {
      if (options.signal?.aborted) throw new ZestError('cancelled', 'Starting the dev server was cancelled.');
      if (exitedEarly) {
        throw new ZestError('tool_failed', `The dev server command exited (code ${exitedEarly.exitCode ?? 'none'}) before it served a page.`, {
          details: { output: proc.tail(30) },
          hint: `Its last output:\n${proc.tail(15)}`,
        });
      }
      if (Date.now() - started > timeoutMs) {
        throw new ZestError('timeout', `The dev server did not answer within ${Math.round(timeoutMs / 1000)} s.`, {
          details: { output: proc.tail(30) },
          hint: detected
            ? `It printed ${detected} but that address did not respond.`
            : 'No local URL appeared in its output; set preview.url in the configuration.',
        });
      }
      if (detected && (await answers(fetchImpl, detected))) {
        const url = detected;
        return { url, command: options.command, pid: proc.pid, tail: proc.tail, stop: proc.stop, exited: proc.exited };
      }
      await sleep(250, options.signal).catch(() => undefined);
    }
  } catch (error) {
    await proc.stop();
    throw error;
  }
}

async function answers(fetchImpl: typeof fetch, url: string): Promise<boolean> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
    await res.body?.cancel().catch(() => undefined);
    return res.status < 500;
  } catch {
    return false;
  }
}
