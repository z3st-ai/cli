import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactor as defaultRedactor, type Redactor } from './redact.js';

/**
 * Structured JSON-lines logging. Logs never go to stdout (stdout is reserved
 * for command output and `--json`), and every record is redacted.
 */

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogRecord {
  time: string;
  level: LogLevel;
  msg: string;
  [field: string]: unknown;
}

export interface LogSink {
  write(record: LogRecord): void;
  close?(): void;
}

export class Logger {
  readonly #sinks: LogSink[];
  readonly #level: number;
  readonly #bindings: Record<string, unknown>;
  readonly #redactor: Redactor;

  constructor(options: { sinks?: LogSink[]; level?: LogLevel; bindings?: Record<string, unknown>; redactor?: Redactor } = {}) {
    this.#sinks = options.sinks ?? [];
    this.#level = LOG_LEVELS.indexOf(options.level ?? 'info');
    this.#bindings = options.bindings ?? {};
    this.#redactor = options.redactor ?? defaultRedactor;
  }

  /** A logger that adds `bindings` to every record and shares this logger's sinks. */
  child(bindings: Record<string, unknown>): Logger {
    return new Logger({
      sinks: this.#sinks,
      level: LOG_LEVELS[this.#level] ?? 'info',
      bindings: { ...this.#bindings, ...bindings },
      redactor: this.#redactor,
    });
  }

  isEnabled(level: LogLevel): boolean {
    return this.#sinks.length > 0 && LOG_LEVELS.indexOf(level) >= this.#level;
  }

  trace(msg: string, fields?: Record<string, unknown>): void {
    this.log('trace', msg, fields);
  }
  debug(msg: string, fields?: Record<string, unknown>): void {
    this.log('debug', msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.log('info', msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.log('warn', msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.log('error', msg, fields);
  }

  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (!this.isEnabled(level)) return;
    const raw = { ...this.#bindings, ...fields };
    const record = {
      time: new Date().toISOString(),
      level,
      msg: this.#redactor.redact(msg),
      ...(this.#redactor.redactValue(raw) as Record<string, unknown>),
    } satisfies LogRecord;
    for (const sink of this.#sinks) {
      try {
        sink.write(record);
      } catch {
        // A failing sink must never break the program that is logging.
      }
    }
  }

  close(): void {
    for (const sink of this.#sinks) sink.close?.();
  }
}

/** Appends one JSON line per record with synchronous writes, so records survive a crash. */
export class FileLogSink implements LogSink {
  #fd: number | undefined;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  write(record: LogRecord): void {
    if (this.#fd === undefined) {
      mkdirSync(dirname(this.path), { recursive: true });
      this.#fd = openSync(this.path, 'a', 0o600);
    }
    writeSync(this.#fd, JSON.stringify(record) + '\n');
  }

  close(): void {
    if (this.#fd !== undefined) {
      closeSync(this.#fd);
      this.#fd = undefined;
    }
  }
}

/** Keeps records in memory; used by tests and by `zest doctor` to show recent warnings. */
export class MemoryLogSink implements LogSink {
  readonly records: LogRecord[] = [];
  write(record: LogRecord): void {
    this.records.push(record);
  }
}

/** A logger with no sinks: every call is a cheap no-op. */
export const silentLogger = new Logger();

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}
