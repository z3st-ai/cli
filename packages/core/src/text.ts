import { randomBytes } from 'node:crypto';

/** A sortable, URL-safe id: `<prefix>_<time base36><random hex>`. */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36).padStart(9, '0')}${randomBytes(5).toString('hex')}`;
}

/**
 * Keeps the start and end of a long text and replaces the middle with a marker
 * that says how much was removed. Used for tool output sent to models.
 */
export function truncateMiddle(text: string, maxChars: number): { text: string; truncated: boolean; omittedChars: number } {
  if (text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };
  const keep = Math.max(0, maxChars - 64);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n… [${omitted} characters omitted] …\n${tail > 0 ? text.slice(-tail) : ''}`,
    truncated: true,
    omittedChars: omitted,
  };
}

/** JSON with object keys sorted, so equal values always serialize identically (prompt-cache stability). */
export function stableStringify(value: unknown, space?: number): string {
  return JSON.stringify(sortKeys(value), null, space);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/**
 * A rough token estimate (≈4 characters per token for English and code).
 * Only used where a provider gives no count; always presented as an estimate.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Pluralizes a count: plural(3, 'file') → "3 files". */
export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}
