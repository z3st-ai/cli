import { describe, expect, it, vi } from 'vitest';
import {
  AsyncQueue,
  EXIT_CODES,
  MemoryLogSink,
  Logger,
  Redactor,
  TypedEmitter,
  ZestError,
  addUsage,
  backoffDelay,
  combineSignals,
  exitCodeFor,
  formatDuration,
  isAbortError,
  parseRetryAfter,
  retry,
  sleep,
  stableStringify,
  timeoutSignal,
  toZestError,
  truncateMiddle,
} from '@zest/core';

describe('errors', () => {
  it('maps codes to stable exit codes', () => {
    expect(exitCodeFor(new ZestError('usage', 'x'))).toBe(EXIT_CODES.usage);
    expect(exitCodeFor(new ZestError('credentials_missing', 'x'))).toBe(EXIT_CODES.auth);
    expect(exitCodeFor(new ZestError('workspace_boundary', 'x'))).toBe(EXIT_CODES.permission);
    expect(exitCodeFor(new ZestError('budget_exceeded', 'x'))).toBe(EXIT_CODES.budget);
    expect(exitCodeFor(new ZestError('rate_limited', 'x'))).toBe(EXIT_CODES.provider);
    expect(exitCodeFor(new ZestError('acceptance_failed', 'x'))).toBe(EXIT_CODES.acceptance);
    expect(exitCodeFor(new ZestError('cancelled', 'x'))).toBe(EXIT_CODES.cancelled);
    expect(exitCodeFor(new Error('plain'))).toBe(EXIT_CODES.failure);
  });

  it('normalizes abort errors to cancelled', () => {
    const abort = new DOMException('aborted', 'AbortError');
    expect(isAbortError(abort)).toBe(true);
    expect(toZestError(abort).code).toBe('cancelled');
    expect(toZestError('weird').code).toBe('internal');
  });

  it('serializes without the cause', () => {
    const e = new ZestError('not_found', 'missing', { hint: 'check the id', details: { id: 1 }, cause: new Error('inner') });
    expect(e.toJSON()).toEqual({ code: 'not_found', message: 'missing', hint: 'check the id', retryable: false, details: { id: 1 } });
  });
});

describe('TypedEmitter', () => {
  it('delivers typed payloads and unsubscribes', () => {
    const emitter = new TypedEmitter<{ a: number; b: string }>();
    const seen: number[] = [];
    const off = emitter.on('a', (n) => seen.push(n));
    emitter.emit('a', 1);
    off();
    emitter.emit('a', 2);
    expect(seen).toEqual([1]);
  });

  it('keeps delivering when one listener throws', () => {
    class Quiet extends TypedEmitter<{ a: number }> {
      errors: unknown[] = [];
      protected override onListenerError(error: unknown): void {
        this.errors.push(error);
      }
    }
    const emitter = new Quiet();
    const seen: number[] = [];
    emitter.on('a', () => {
      throw new Error('boom');
    });
    emitter.on('a', (n) => seen.push(n));
    emitter.emit('a', 5);
    expect(seen).toEqual([5]);
    expect(emitter.errors).toHaveLength(1);
  });
});

describe('AsyncQueue', () => {
  it('yields buffered and later values, then ends', async () => {
    const q = new AsyncQueue<number | undefined>();
    q.push(1);
    q.push(undefined);
    setTimeout(() => {
      q.push(3);
      q.end();
    }, 5);
    const out: Array<number | undefined> = [];
    for await (const v of q) out.push(v);
    expect(out).toEqual([1, undefined, 3]);
  });

  it('propagates failure to the consumer', async () => {
    const q = new AsyncQueue<number>();
    setTimeout(() => q.fail(new Error('nope')), 1);
    await expect(
      (async () => {
        for await (const _ of q) void _;
      })(),
    ).rejects.toThrow('nope');
  });
});

describe('abort helpers', () => {
  it('sleep rejects with cancelled when aborted', async () => {
    const c = new AbortController();
    const p = sleep(10_000, c.signal);
    c.abort();
    await expect(p).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('timeoutSignal aborts with a timeout error', async () => {
    const s = timeoutSignal(10, undefined, 'Polling');
    await new Promise((r) => setTimeout(r, 30));
    expect(s.aborted).toBe(true);
    expect((s.reason as ZestError).code).toBe('timeout');
    expect((s.reason as ZestError).message).toContain('Polling timed out');
  });

  it('combineSignals follows any input', () => {
    const a = new AbortController();
    const b = new AbortController();
    const s = combineSignals(a.signal, undefined, b.signal);
    b.abort('x');
    expect(s.aborted).toBe(true);
  });

  it('formats durations', () => {
    expect(formatDuration(250)).toBe('250 ms');
    expect(formatDuration(1500)).toBe('1.5 s');
    expect(formatDuration(120_000)).toBe('2 min');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
  });
});

describe('retry', () => {
  const fast = { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 5, jitter: false };

  it('retries retryable failures and returns the result', async () => {
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        if (calls < 3) throw new Error('flaky');
        return 'ok';
      },
      { policy: fast, shouldRetry: () => ({ retry: true }) },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('stops on non-retryable errors and after maxAttempts', async () => {
    let calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new Error('fatal');
        },
        { policy: fast, shouldRetry: () => ({ retry: false }) },
      ),
    ).rejects.toThrow('fatal');
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      retry(
        async () => {
          calls++;
          throw new Error('always');
        },
        { policy: fast, shouldRetry: () => ({ retry: true }) },
      ),
    ).rejects.toThrow('always');
    expect(calls).toBe(4);
  });

  it('honors a server-provided delay, capped by maxDelayMs', async () => {
    const onRetry = vi.fn();
    let calls = 0;
    await retry(
      async () => {
        if (calls++ === 0) throw new Error('429');
        return 1;
      },
      { policy: fast, shouldRetry: () => ({ retry: true, delayMs: 999 }), onRetry },
    );
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ delayMs: 5, attempt: 1 }));
  });

  it('computes exponential backoff with jitter bounds', () => {
    const p = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 30_000, jitter: false };
    expect([1, 2, 3, 4].map((a) => backoffDelay(a, p))).toEqual([1000, 2000, 4000, 8000]);
    expect(backoffDelay(10, p)).toBe(30_000);
    expect(backoffDelay(1, { ...p, jitter: true }, () => 0)).toBe(500);
  });

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter('1.5')).toBe(1500);
    const now = Date.parse('2026-12-07T00:00:00Z');
    expect(parseRetryAfter('Mon, 07 Dec 2026 00:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('redaction and logging', () => {
  it('removes registered secrets and key-shaped strings', () => {
    const r = new Redactor();
    r.addSecret('my-very-private-value');
    r.addSecret('short'); // ignored: too short to be a real key
    const text = [
      'key my-very-private-value end',
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123',
      'ms_live_h8sKx2abcdefgh',
      'Authorization: Bearer abc.def.ghi-jkl_mno',
      'AIzaSyA1234567890abcdefghijklmnopqrstuv',
      'short stays',
    ].join('\n');
    const out = r.redact(text);
    expect(out).not.toContain('my-very-private-value');
    expect(out).not.toContain('sk-ant-api03');
    expect(out).not.toContain('ms_live_h8sK');
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('AIzaSy');
    expect(out).toContain('short stays');
  });

  it('redacts values under secret-named keys and handles cycles', () => {
    const r = new Redactor();
    const value: Record<string, unknown> = { apiKey: 'anything', nested: { Authorization: 'x', ok: 'fine' } };
    value.self = value;
    expect(r.redactValue(value)).toEqual({
      apiKey: '[REDACTED]',
      nested: { Authorization: '[REDACTED]', ok: 'fine' },
      self: '[Circular]',
    });
  });

  it('logger writes redacted, level-filtered records with bindings', () => {
    const sink = new MemoryLogSink();
    const r = new Redactor();
    r.addSecret('super-secret-token');
    const log = new Logger({ sinks: [sink], level: 'info', redactor: r }).child({ component: 'test' });
    log.debug('hidden');
    log.info('using super-secret-token', { headers: { 'x-api-key': 'k' } });
    expect(sink.records).toHaveLength(1);
    const rec = sink.records[0]!;
    expect(rec.msg).toBe('using [REDACTED]');
    expect(rec.component).toBe('test');
    expect(rec.headers).toEqual({ 'x-api-key': '[REDACTED]' });
  });
});

describe('text and usage helpers', () => {
  it('truncates the middle and reports what was removed', () => {
    const input = 'a'.repeat(500) + 'b'.repeat(500);
    const t = truncateMiddle(input, 200);
    expect(t.truncated).toBe(true);
    expect(t.text.length).toBeLessThan(260);
    expect(t.text.startsWith('a')).toBe(true);
    expect(t.text.endsWith('b')).toBe(true);
    expect(t.text).toMatch(/\[\d+ characters omitted\]/);
    expect(truncateMiddle('short', 200)).toEqual({ text: 'short', truncated: false, omittedChars: 0 });
  });

  it('stableStringify sorts keys recursively', () => {
    expect(stableStringify({ b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } })).toBe('{"a":{"c":[{"y":2,"z":1}],"d":1},"b":1}');
  });

  it('adds usage, leaving absent fields absent', () => {
    expect(addUsage({ inputTokens: 1 }, { inputTokens: 2, outputTokens: 3 })).toEqual({ inputTokens: 3, outputTokens: 3 });
    expect(addUsage({}, {})).toEqual({});
  });
});
