import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { ZestError, type RetryPolicy } from '@zest/core';
import { HttpStatusError, httpRequest } from '../http.js';
import {
  CreateResponseSchema,
  ErrorBodySchema,
  GENERATION_ID_RE,
  GenerationDeletedSchema,
  GenerationListSchema,
  GenerationSchema,
  JUICE_DEFAULT_BASE_URL,
  JUICE_LIMITS,
  MeSchema,
  ModelListSchema,
  type CreateGenerationRequest,
  type Generation,
  type GenerationStatus,
} from './schemas.js';

export interface JuiceClientOptions {
  apiKey: string;
  baseUrl?: string;
  userAgent?: string;
  /** Per-request timeout (a `wait: "completed"` create adds its wait on top). */
  timeoutMs?: number;
  retryPolicy?: RetryPolicy;
  fetchImpl?: typeof fetch;
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

/**
 * Documented retry policy (Errors & limits → Retries): retry network failures,
 * 500 and 503 with growing delays (1 s, 2 s, 4 s…), and 429 after Retry-After;
 * never retry 400/401/402/403/404/409/413 unchanged.
 */
export const JUICE_RETRY_POLICY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 60_000, jitter: true };

/**
 * A typed client for the Juice Platform REST API. One method per documented
 * endpoint; responses are validated. No undocumented endpoint is called.
 */
export class JuiceClient {
  readonly baseUrl: string;
  readonly #options: JuiceClientOptions;

  constructor(options: JuiceClientOptions) {
    if (!options.apiKey) {
      throw new ZestError('credentials_missing', 'No Juice API key is configured.', {
        hint: 'Set JUICE_API_KEY, or run `zest auth juice`. Keys are created in the Juice Platform dashboard (https://tryjuice.ai/platform/dashboard).',
      });
    }
    this.#options = options;
    this.baseUrl = (options.baseUrl ?? JUICE_DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  /** GET /me: the key, active jobs, and limits. The documented way to check a key. */
  me(signal?: AbortSignal): Promise<z.infer<typeof MeSchema>> {
    return this.#json('GET', '/me', MeSchema, { signal });
  }

  /** GET /models */
  listModels(signal?: AbortSignal): Promise<z.infer<typeof ModelListSchema>> {
    return this.#json('GET', '/models', ModelListSchema, { signal });
  }

  /**
   * POST /generations. Always sends an Idempotency-Key, so a retried create
   * returns the original job(s) instead of starting (and billing) new ones.
   */
  async createGeneration(
    request: CreateGenerationRequest,
    options: { signal?: AbortSignal; idempotencyKey?: string; requestId?: string } = {},
  ): Promise<{ generations: Generation[]; status: number }> {
    validateCreate(request);
    const idempotencyKey = options.idempotencyKey ?? randomUUID();
    const waitMs = request.wait === 'completed' ? (request.wait_timeout_ms ?? 20_000) : 0;
    const { body, status } = await this.#send('POST', '/generations', {
      body: request,
      headers: { 'idempotency-key': idempotencyKey, ...(options.requestId ? { 'x-request-id': options.requestId } : {}) },
      timeoutMs: (this.#options.timeoutMs ?? 30_000) + waitMs,
      signal: options.signal,
    });
    const parsed = parse(CreateResponseSchema, body, 'POST /generations');
    return { generations: 'data' in parsed ? parsed.data : [parsed], status };
  }

  /** GET /generations/{id}, optionally with `include=artifacts`. */
  async getGeneration(id: string, options: { includeArtifacts?: boolean; signal?: AbortSignal } = {}): Promise<Generation> {
    assertId(id);
    const query = options.includeArtifacts ? '?include=artifacts' : '';
    return this.#json('GET', `/generations/${id}${query}`, GenerationSchema, { signal: options.signal });
  }

  /** GET /generations (newest first, without artifacts). */
  listGenerations(
    options: { limit?: number; cursor?: string; status?: GenerationStatus; signal?: AbortSignal } = {},
  ): Promise<z.infer<typeof GenerationListSchema>> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.status) params.set('status', options.status);
    const q = params.size > 0 ? `?${params}` : '';
    return this.#json('GET', `/generations${q}`, GenerationListSchema, { signal: options.signal });
  }

  /** GET /generations/{id}/html: the completed page. 409 while not completed. */
  async getGenerationHtml(id: string, signal?: AbortSignal): Promise<string> {
    assertId(id);
    const response = await this.#raw('GET', `/generations/${id}/html`, { signal });
    return response.text();
  }

  /** POST /generations/{id}/cancel: stops a pending or processing job within seconds. */
  async cancelGeneration(id: string, signal?: AbortSignal): Promise<Generation> {
    assertId(id);
    return this.#json('POST', `/generations/${id}/cancel`, GenerationSchema, { signal, body: {} });
  }

  /** DELETE /generations/{id}: cancels if running, deletes page and images, keeps a tombstone. */
  async deleteGeneration(id: string, signal?: AbortSignal): Promise<z.infer<typeof GenerationDeletedSchema>> {
    assertId(id);
    return this.#json('DELETE', `/generations/${id}`, GenerationDeletedSchema, { signal });
  }

  async #json<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    schema: z.ZodType<T>,
    options: { signal?: AbortSignal | undefined; body?: unknown },
  ): Promise<T> {
    const { body } = await this.#send(method, path, options);
    return parse(schema, body, `${method} ${path.replace(/\?.*$/, '')}`);
  }

  async #send(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: { signal?: AbortSignal | undefined; body?: unknown; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<{ body: unknown; status: number }> {
    const response = await this.#raw(method, path, options);
    const text = await response.text();
    try {
      return { body: JSON.parse(text) as unknown, status: response.status };
    } catch (error) {
      throw new ZestError('provider_error', `Juice returned a response that is not JSON for ${method} ${path}.`, { cause: error });
    }
  }

  #raw(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: { signal?: AbortSignal | undefined; body?: unknown; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<Response> {
    return httpRequest(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#options.apiKey}`,
        accept: 'application/json, text/html',
        ...(this.#options.userAgent ? { 'user-agent': this.#options.userAgent } : {}),
        ...options.headers,
      },
      body: options.body,
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: options.timeoutMs ?? this.#options.timeoutMs ?? 30_000,
      retryPolicy: this.#options.retryPolicy ?? JUICE_RETRY_POLICY,
      shouldRetry: juiceShouldRetry,
      toError: juiceError,
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
      ...(this.#options.onRetry ? { onRetry: this.#options.onRetry } : {}),
    });
  }
}

function juiceShouldRetry(error: unknown): { retry: boolean; delayMs?: number } {
  if (error instanceof HttpStatusError) {
    if (error.status === 429) return error.retryAfterMs === undefined ? { retry: true } : { retry: true, delayMs: error.retryAfterMs };
    if (error.status === 500 || error.status === 503) return { retry: true };
    return { retry: false };
  }
  if (error instanceof ZestError) return { retry: error.retryable && error.code !== 'cancelled' };
  return { retry: true };
}

/** Maps the error codes the Juice API documents to Zest errors. */
export function juiceError(response: Response, text: string): ZestError {
  const parsed = ErrorBodySchema.safeParse(safeJson(text));
  const status = response.status;
  const code = parsed.success ? parsed.data.error.code : undefined;
  const requestId = parsed.success ? parsed.data.error.request_id : (response.headers.get('x-request-id') ?? undefined);
  const details = parsed.success ? parsed.data.error.details : undefined;
  const serverMessage = parsed.success ? parsed.data.error.message : `HTTP ${status}`;
  const message = `Juice: ${serverMessage}`;
  const base = { details: { status, ...(code ? { code } : {}), ...(requestId ? { requestId } : {}), ...(details ? { server: details } : {}) } };

  switch (code ?? statusToCode(status)) {
    case 'UNAUTHORIZED':
      return new ZestError('auth_failed', message, {
        ...base,
        hint: 'Check JUICE_API_KEY (or `zest auth juice`). Keys can be revoked or expire in the Juice Platform dashboard.',
      });
    case 'PLATFORM_ACCESS_DISABLED':
      return new ZestError('auth_failed', message, { ...base, hint: 'API access is turned off for this Juice account; contact Juice support.' });
    case 'REQUEST_NOT_ALLOWED':
      return new ZestError('content_refused', message, { ...base, hint: 'The brief was refused under Juice usage or content policy.' });
    case 'INSUFFICIENT_FUNDS': {
      const billing = typeof details?.billing_url === 'string' ? details.billing_url : 'the Juice Platform dashboard';
      return new ZestError('insufficient_funds', message, { ...base, hint: `Add credits at ${billing}.` });
    }
    case 'INVALID_REQUEST':
    case 'PAYLOAD_TOO_LARGE':
      return new ZestError('invalid_request', message, base);
    case 'NOT_FOUND':
      return new ZestError('not_found', message, base);
    case 'GENERATION_NOT_COMPLETED':
      return new ZestError('conflict', message, base);
    case 'TOO_MANY_REQUESTS':
      return new ZestError('rate_limited', message, {
        ...base,
        retryable: true,
        hint: 'The account already has the maximum number of Juice jobs in flight; Zest waits for Retry-After.',
      });
    case 'PLATFORM_UNAVAILABLE':
      return new ZestError('provider_unavailable', message, { ...base, retryable: true });
    case 'INTERNAL_ERROR':
      return new ZestError('provider_error', message, { ...base, retryable: true });
    default:
      return new ZestError(status >= 500 ? 'provider_error' : 'invalid_request', message, { ...base, retryable: status >= 500 });
  }
}

function statusToCode(status: number): string | undefined {
  return (
    {
      400: 'INVALID_REQUEST',
      401: 'UNAUTHORIZED',
      403: 'PLATFORM_ACCESS_DISABLED',
      402: 'INSUFFICIENT_FUNDS',
      404: 'NOT_FOUND',
      409: 'GENERATION_NOT_COMPLETED',
      413: 'PAYLOAD_TOO_LARGE',
      429: 'TOO_MANY_REQUESTS',
      500: 'INTERNAL_ERROR',
      503: 'PLATFORM_UNAVAILABLE',
    } as Record<number, string>
  )[status];
}

function validateCreate(r: CreateGenerationRequest): void {
  const prompt = r.prompt.trim();
  const fail = (msg: string): never => {
    throw new ZestError('invalid_request', `Juice request: ${msg}`);
  };
  if (prompt.length < 1 || prompt.length > JUICE_LIMITS.maxPromptChars) fail(`the brief must be 1 to ${JUICE_LIMITS.maxPromptChars} characters (got ${prompt.length}).`);
  if ((r.images?.length ?? 0) > JUICE_LIMITS.maxImages) fail(`at most ${JUICE_LIMITS.maxImages} images.`);
  if ((r.reference_ids?.length ?? 0) > JUICE_LIMITS.maxReferences) fail(`at most ${JUICE_LIMITS.maxReferences} reference generations.`);
  for (const id of r.reference_ids ?? []) if (!GENERATION_ID_RE.test(id)) fail(`"${id}" is not a generation id.`);
  if (r.count !== undefined && (r.count < 1 || r.count > JUICE_LIMITS.maxCount)) fail(`count must be 1 to ${JUICE_LIMITS.maxCount}.`);
  if (r.seed !== undefined && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed > JUICE_LIMITS.seedMax)) fail('seed is out of range.');
  for (const img of r.images ?? []) if (!/^(https:\/\/|data:image\/)/.test(img)) fail('images must be https URLs or data:image URLs.');
}

function assertId(id: string): void {
  if (!GENERATION_ID_RE.test(id)) throw new ZestError('invalid_request', `"${id}" is not a Juice generation id.`);
}

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ZestError('provider_error', `Juice returned an unexpected response for ${what} (${issue?.path.join('.') || 'root'}: ${issue?.message}).`, {
      hint: `Zest was built against Juice API spec version 2026-10-15; the API may have changed.`,
    });
  }
  return result.data;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
