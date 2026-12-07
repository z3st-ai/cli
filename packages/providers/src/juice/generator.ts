import { randomUUID } from 'node:crypto';
import { ZestError, sleep, type Usage } from '@zest/core';
import type {
  DesignArtifact,
  DesignBrief,
  DesignGenerateOptions,
  DesignGenerator,
  DesignGeneratorCapabilities,
  DesignProgress,
} from '../types.js';
import { JuiceClient, type JuiceClientOptions } from './client.js';
import { JUICE_LIMITS, type Generation } from './schemas.js';

export interface JuiceGeneratorOptions extends JuiceClientOptions {
  /** `juice-1` (default) or `juice-latest`. */
  model?: string;
  /** Poll interval, clamped to the documented 2–5 s range. Default 3 s. */
  pollIntervalMs?: number;
  /** Give up after this long. Default: the documented 60-minute job limit plus 5 minutes. */
  maxWaitMs?: number;
  /** Tests only: allows poll intervals below the documented minimum. */
  unsafeAllowFastPolling?: boolean;
}

export const JUICE_CAPABILITIES: DesignGeneratorCapabilities = {
  maxPromptChars: JUICE_LIMITS.maxPromptChars,
  maxImages: JUICE_LIMITS.maxImages,
  maxReferences: JUICE_LIMITS.maxReferences,
  maxVariants: JUICE_LIMITS.maxCount,
  seed: true,
  cancellation: true,
  streaming: false,
};

const TERMINAL = new Set(['completed', 'failed', 'canceled', 'deleted']);

/**
 * Juice-1 as a DesignGenerator. Creates the job(s) with an
 * idempotency key, polls every 2–5 s (documented interval), reports stage
 * progress, cancels server-side when the caller aborts, and returns the
 * finished HTML with its hosted assets.
 */
export class JuiceDesignGenerator implements DesignGenerator {
  readonly provider = 'juice';
  readonly model: string;
  readonly capabilities = JUICE_CAPABILITIES;
  readonly client: JuiceClient;
  /** Effective poll interval after clamping to the documented range. */
  readonly pollIntervalMs: number;
  readonly #maxWaitMs: number;

  constructor(options: JuiceGeneratorOptions) {
    this.client = new JuiceClient(options);
    this.model = options.model ?? 'juice-1';
    const requested = options.pollIntervalMs ?? 3000;
    this.pollIntervalMs = options.unsafeAllowFastPolling ? requested : Math.min(JUICE_LIMITS.pollMaxMs, Math.max(JUICE_LIMITS.pollMinMs, requested));
    this.#maxWaitMs = options.maxWaitMs ?? JUICE_LIMITS.jobRunTimeMs + 5 * 60_000;
  }

  /** GET /me and GET /models: checks the key and that the model id (or alias) exists. Starts no job. */
  async verify(signal?: AbortSignal): Promise<string> {
    const me = await this.client.me(signal);
    const models = await this.client.listModels(signal);
    const known = models.data.some((m) => m.id === this.model || m.aliases.includes(this.model));
    if (!known) {
      throw new ZestError('not_found', `Juice does not list the model "${this.model}".`, {
        hint: `Available: ${models.data.map((m) => m.id).join(', ')}`,
      });
    }
    const jobs = me.limits.max_active_jobs === null ? `${me.active_jobs} active jobs` : `${me.active_jobs}/${me.limits.max_active_jobs} active jobs`;
    return `key ${me.api_key.prefix}… (${me.api_key.name}) works; ${this.model} is available; ${jobs}`;
  }

  async generate(brief: DesignBrief, options: DesignGenerateOptions = {}): Promise<DesignArtifact[]> {
    const started = Date.now();
    const { signal } = options;
    const { generations } = await this.client.createGeneration(
      {
        prompt: brief.prompt,
        model: this.model,
        ...(brief.images?.length ? { images: brief.images } : {}),
        ...(brief.referenceIds?.length ? { reference_ids: brief.referenceIds } : {}),
        ...(brief.variants && brief.variants > 1 ? { count: brief.variants } : {}),
        ...(brief.seed !== undefined ? { seed: brief.seed } : {}),
        wait: 'none',
      },
      { idempotencyKey: options.idempotencyKey ?? randomUUID(), ...(signal ? { signal } : {}) },
    );

    const ids = generations.map((g) => g.id);
    try {
      const finals = await Promise.all(generations.map((g) => this.#follow(g, started, options)));
      return await Promise.all(finals.map((g) => this.#artifact(g, started, signal)));
    } catch (error) {
      // Stop every job, not only the one that failed, so nothing keeps running (and billing)
      // unobserved. Canceling a finished job is documented to return it unchanged.
      await this.#cancelAll(ids);
      throw error;
    }
  }

  async #follow(initial: Generation, started: number, options: DesignGenerateOptions): Promise<Generation> {
    let current = initial;
    const deadline = started + this.#maxWaitMs;
    for (;;) {
      options.onProgress?.(progressOf(current, started));
      if (TERMINAL.has(current.status)) return assertCompleted(current);
      if (Date.now() > deadline) {
        await this.#cancelAll([current.id]);
        throw new ZestError('timeout', `Juice generation ${current.id} did not finish within ${Math.round(this.#maxWaitMs / 60_000)} minutes; it was canceled.`, {
          retryable: true,
        });
      }
      await sleep(this.pollIntervalMs, options.signal);
      current = await this.client.getGeneration(current.id, options.signal ? { signal: options.signal } : {});
    }
  }

  async #artifact(g: Generation, started: number, signal: AbortSignal | undefined): Promise<DesignArtifact> {
    const full = g.artifacts?.html ? g : await this.client.getGeneration(g.id, { includeArtifacts: true, ...(signal ? { signal } : {}) });
    const html = full.artifacts?.html;
    if (!html) {
      throw new ZestError('provider_error', `Juice generation ${g.id} completed without a page.`, { details: { generationId: g.id } });
    }
    const usage: Usage = {};
    if (full.usage?.prompt_tokens != null) usage.inputTokens = full.usage.prompt_tokens;
    if (full.usage?.completion_tokens != null) usage.outputTokens = full.usage.completion_tokens;
    if (full.usage?.images_generated != null) usage.imagesGenerated = full.usage.images_generated;
    return {
      generationId: full.id,
      provider: this.provider,
      model: full.model,
      title: full.title ?? null,
      html,
      assets: (full.artifacts?.assets ?? []).map((a) => ({
        url: a.url,
        width: a.width,
        height: a.height,
        alt: a.alt,
        contentType: a.content_type,
        bytes: a.bytes,
      })),
      seed: full.seed ?? null,
      usage,
      warnings: full.warnings ?? [],
      durationMs: Date.now() - started,
    };
  }

  /** Best effort: the caller is already failing, so cancellation errors are swallowed. */
  async #cancelAll(ids: string[]): Promise<void> {
    await Promise.all(
      ids.map((id) =>
        this.client.cancelGeneration(id, AbortSignal.timeout(10_000)).catch(() => undefined),
      ),
    );
  }
}

function assertCompleted(g: Generation): Generation {
  if (g.status === 'completed') return g;
  if (g.status === 'canceled') throw new ZestError('cancelled', `Juice generation ${g.id} was canceled.`);
  if (g.status === 'deleted') throw new ZestError('not_found', `Juice generation ${g.id} was deleted.`);
  const code = g.error?.code ?? 'GENERATION_FAILED';
  const message = `Juice generation ${g.id} failed: ${g.error?.message ?? 'no reason given'} (${code}).`;
  const details = { generationId: g.id, code };
  if (code === 'CONTENT_FILTERED') return fail(new ZestError('content_refused', message, { details }));
  if (code === 'TIMEOUT' || code === 'INTERRUPTED' || code === 'INTERNAL_ERROR') {
    return fail(new ZestError('provider_error', message, { details, retryable: true }));
  }
  return fail(new ZestError('provider_error', message, { details }));
}

function fail(error: ZestError): never {
  throw error;
}

export function progressOf(g: Generation, started: number): DesignProgress {
  const parts: string[] = [];
  if (g.stages) {
    parts.push(`page ${g.stages.page.status}`);
    const img = g.stages.images;
    if (img.status === 'skipped') parts.push('images skipped');
    else if (img.total != null && img.total > 0) parts.push(`images ${img.generated ?? 0}/${img.total}`);
    else parts.push(`images ${img.status}`);
  }
  const status = g.status === 'deleted' ? 'canceled' : g.status;
  return { generationId: g.id, status, detail: parts.length > 0 ? parts.join(' · ') : g.status, elapsedMs: Date.now() - started };
}
