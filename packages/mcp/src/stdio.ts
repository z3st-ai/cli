import type { ChildProcess } from 'node:child_process';
import { spawn } from 'cross-spawn';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { killTree, processRegistry } from '@zest/core';

export interface StdioServerProcess {
  command: string;
  args: readonly string[];
  /** The complete environment of the server process (already scrubbed of credentials). */
  env: Record<string, string>;
  cwd: string;
}

/**
 * The MCP stdio transport (newline-delimited JSON-RPC on stdin/stdout) over a
 * child process Zest owns: started in its own process group on POSIX so
 * `close()` stops the whole tree (an `npx` wrapper and the server it runs),
 * `taskkill /T` on Windows, tracked for cleanup if Zest exits. `cross-spawn`
 * resolves `.cmd` shims on Windows (`npx`, `uvx`) without a shell string.
 * stderr is kept (last lines) for error messages and passed to `onStderr`.
 */
export class ProcessStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  readonly #params: StdioServerProcess;
  readonly #onStderr: ((line: string) => void) | undefined;
  readonly #buffer = new ReadBuffer();
  readonly #stderr: string[] = [];
  #child: ChildProcess | undefined;
  #closing = false;
  /**
   * Messages are delivered one microtask apart, in order. The SDK runs
   * notification handlers a microtask after delivery but settles responses at
   * once, so a progress notification and the response that follows it in the
   * same chunk would otherwise lose the notification.
   */
  #delivery: Promise<void> = Promise.resolve();

  constructor(params: StdioServerProcess, options: { onStderr?: (line: string) => void } = {}) {
    this.#params = params;
    this.#onStderr = options.onStderr;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** The last lines the server wrote to stderr. */
  stderrTail(lines = 12): string {
    return this.#stderr.slice(-lines).join('\n');
  }

  start(): Promise<void> {
    if (this.#child) throw new Error('ProcessStdioTransport already started.');
    return new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(this.#params.command, [...this.#params.args], {
          cwd: this.#params.cwd,
          env: this.#params.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          shell: false,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.#child = child;
      let started = false;
      child.once('error', (error) => {
        if (!started) reject(error);
        else this.onerror?.(error);
      });
      child.once('spawn', () => {
        started = true;
        processRegistry.add(child);
        resolve();
      });
      child.once('close', () => {
        this.#child = undefined;
        this.onclose?.();
      });
      child.stdin?.on('error', (error) => this.onerror?.(error));
      child.stdout?.on('data', (chunk: Buffer) => {
        this.#buffer.append(chunk);
        for (;;) {
          let message: JSONRPCMessage | null;
          try {
            message = this.#buffer.readMessage();
          } catch (error) {
            // A line that is not JSON-RPC (a server logging to stdout): reported and skipped.
            this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            continue;
          }
          if (message === null) break;
          const m = message;
          this.#delivery = this.#delivery.then(() => {
            try {
              this.onmessage?.(m);
            } catch (error) {
              this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            }
          });
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (!line.trim()) continue;
          this.#stderr.push(line);
          this.#onStderr?.(line);
        }
        if (this.#stderr.length > 200) this.#stderr.splice(0, this.#stderr.length - 200);
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stdin = this.#child?.stdin;
      if (!stdin || stdin.destroyed) {
        reject(new Error('The MCP server process is not running.'));
        return;
      }
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', () => resolve());
    });
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    const child = this.#child;
    this.#buffer.clear();
    if (!child) return;
    child.stdin?.end();
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    if (child.pid !== undefined) await killTree(child.pid);
    // A process that left the group can keep the pipes open; do not wait on it forever.
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000).unref())]);
  }
}

/** Where `StreamServerTransport` writes: a Node stream, or anything with `write` (an injected stdout in tests). */
export interface MessageOutput {
  write(text: string): unknown;
  once?(event: 'drain', listener: () => void): unknown;
}

/**
 * The server side of the stdio transport over given streams (`zest mcp
 * serve`: the process's stdin and stdout). Like the client transport, it
 * delivers messages in order, one microtask apart. `onclose` fires when the
 * input ends: the client went away.
 */
export class StreamServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  readonly #input: NodeJS.ReadableStream;
  readonly #output: MessageOutput;
  readonly #buffer = new ReadBuffer();
  #delivery: Promise<void> = Promise.resolve();
  #closed = false;
  readonly #onData = (chunk: Buffer | string): void => {
    this.#buffer.append(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.#buffer.readMessage();
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (message === null) break;
      const m = message;
      this.#delivery = this.#delivery.then(() => {
        try {
          this.onmessage?.(m);
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
      });
    }
  };
  readonly #onEnd = (): void => void this.close();
  readonly #onError = (error: Error): void => this.onerror?.(error);

  constructor(input: NodeJS.ReadableStream, output: MessageOutput) {
    this.#input = input;
    this.#output = output;
  }

  async start(): Promise<void> {
    this.#input.on('data', this.#onData);
    this.#input.on('end', this.#onEnd);
    this.#input.on('close', this.#onEnd);
    this.#input.on('error', this.#onError);
  }

  send(message: JSONRPCMessage): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('The transport is closed.'));
    return new Promise<void>((resolve) => {
      const accepted = this.#output.write(serializeMessage(message));
      // Only a real stream signals backpressure; anything else is taken as written.
      if (accepted === false && this.#output.once) this.#output.once('drain', () => resolve());
      else resolve();
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#input.off('data', this.#onData);
    this.#input.off('end', this.#onEnd);
    this.#input.off('close', this.#onEnd);
    this.#input.off('error', this.#onError);
    this.#buffer.clear();
    await this.#delivery;
    this.onclose?.();
  }
}
