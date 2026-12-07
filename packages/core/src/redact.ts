/**
 * Credential redaction. Applied to every log record, persisted tool output,
 * and error message that leaves the process. Two mechanisms:
 *   1. exact values registered at runtime (the keys Zest actually loaded);
 *   2. patterns for key-shaped strings Zest did not load (pasted keys, keys in files).
 */

const REDACTED = '[REDACTED]';

/** Key-shaped strings for providers Zest talks to, plus common tokens. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{16,}/g, // Anthropic
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /\bms_live_[A-Za-z0-9_-]{8,}/g, // Juice Platform
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /(?<=\b[Bb]earer\s+)[A-Za-z0-9._~+/=-]{12,}/g, // Authorization: Bearer <token>
];

/** Object keys whose values are always secret, whatever they look like. */
const SECRET_KEY_RE = /^(?:api[-_]?key|x[-_]api[-_]key|authorization|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|passwd|cookie|set-cookie)$/i;

const MIN_REGISTERED_LENGTH = 8;

export class Redactor {
  readonly #secrets = new Set<string>();

  /** Registers a secret value so every later redaction removes it. Short values are ignored. */
  addSecret(value: string | undefined | null): void {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length >= MIN_REGISTERED_LENGTH) this.#secrets.add(trimmed);
  }

  get size(): number {
    return this.#secrets.size;
  }

  redact(text: string): string {
    let out = text;
    // Longest first, so a secret containing another is removed whole.
    for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length)) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    for (const pattern of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      out = out.replace(pattern, REDACTED);
    }
    return out;
  }

  /** Deep-redacts strings inside plain data. Cycles are replaced with "[Circular]". */
  redactValue(value: unknown): unknown {
    return this.#walk(value, new WeakSet());
  }

  #walk(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.redact(value);
    if (typeof value !== 'object' || value === null) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (value instanceof Error) {
      return { name: value.name, message: this.redact(value.message) };
    }
    if (Array.isArray(value)) return value.map((v) => this.#walk(v, seen));
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SECRET_KEY_RE.test(key) && v !== null && v !== undefined && v !== '' ? REDACTED : this.#walk(v, seen);
    }
    return out;
  }
}

/** Process-wide redactor. Credential loading registers every key it returns. */
export const redactor = new Redactor();
