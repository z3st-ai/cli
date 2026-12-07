import { z } from 'zod';

/**
 * Juice Platform API response shapes, from the OpenAPI document
 * (https://api.tryjuice.ai/v1/openapi.json, info.version 2026-10-15).
 * From the Juice OpenAPI document (https://api.tryjuice.ai/v1/openapi.json). Objects are not strict: the server may add
 * fields, and unknown fields are dropped rather than rejected.
 */

export const JUICE_SPEC_VERSION = '2026-10-15';
export const JUICE_DEFAULT_BASE_URL = 'https://api.tryjuice.ai/v1';
export const JUICE_MODELS = ['juice-1', 'juice-latest'] as const;
export const GENERATION_ID_RE = /^gen_[A-Za-z0-9_-]{24}$/;

/** Documented request limits (CreateGenerationRequest + Errors & limits page). */
export const JUICE_LIMITS = {
  maxPromptChars: 32_000,
  maxImages: 4,
  maxReferences: 5,
  maxCount: 4,
  waitTimeoutMinMs: 1000,
  waitTimeoutMaxMs: 290_000,
  seedMax: 2_147_483_647,
  /** Documented job run time; the job then fails with TIMEOUT. */
  jobRunTimeMs: 60 * 60_000,
  /** Documented polling interval range: every 2 to 5 seconds. */
  pollMinMs: 2000,
  pollMaxMs: 5000,
} as const;

const nullableInt = z.number().int().nullable();
const nullableTime = z.string().nullable();

const StageSchema = z.object({
  status: z.enum(['pending', 'processing', 'completed', 'skipped', 'failed']),
  started_at: nullableTime.optional(),
  completed_at: nullableTime.optional(),
  duration_ms: nullableInt.optional(),
});

export const GenerationStatusSchema = z.enum(['pending', 'processing', 'completed', 'failed', 'canceled', 'deleted']);
export type GenerationStatus = z.infer<typeof GenerationStatusSchema>;

export const AssetSchema = z.object({
  url: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  alt: z.string(),
  content_type: z.string(),
  bytes: z.number().int(),
});

export const GenerationSchema = z.object({
  id: z.string(),
  object: z.literal('generation'),
  status: GenerationStatusSchema,
  source: z.string().optional(),
  model: z.string(),
  prompt: z.string().optional(),
  seed: nullableInt.optional(),
  title: z.string().nullable().optional(),
  share_url: z.string().nullable().optional(),
  reference_ids: z.array(z.string()).optional(),
  stages: z
    .object({
      page: StageSchema.extend({ chars: nullableInt.optional(), finish_reason: z.string().nullable().optional() }),
      images: StageSchema.extend({ generated: nullableInt.optional(), total: nullableInt.optional() }),
    })
    .optional(),
  usage: z
    .object({
      prompt_tokens: nullableInt.optional(),
      completion_tokens: nullableInt.optional(),
      images_generated: nullableInt.optional(),
    })
    .nullable()
    .optional(),
  warnings: z.array(z.string()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
  attempts: z.number().int().optional(),
  artifacts: z
    .object({ html: z.string().nullable(), assets: z.array(AssetSchema) })
    .nullable()
    .optional(),
  created_at: z.string(),
  started_at: nullableTime.optional(),
  completed_at: nullableTime.optional(),
});
export type Generation = z.infer<typeof GenerationSchema>;

export const GenerationBatchSchema = z.object({ object: z.literal('list'), data: z.array(GenerationSchema) });

export const CreateResponseSchema = z.union([GenerationSchema, GenerationBatchSchema]);

export const GenerationListSchema = z.object({
  object: z.literal('list'),
  data: z.array(GenerationSchema),
  next_cursor: z.string().nullable(),
});

export const GenerationDeletedSchema = z.object({
  id: z.string(),
  object: z.literal('generation'),
  status: z.literal('deleted'),
  deleted_at: z.string(),
});

export const ModelListSchema = z.object({
  object: z.literal('list'),
  data: z.array(
    z.object({
      id: z.string(),
      object: z.literal('model'),
      default: z.boolean(),
      name: z.string(),
      aliases: z.array(z.string()),
    }),
  ),
});

export const MeSchema = z.object({
  api_key: z.object({
    id: z.string(),
    name: z.string(),
    prefix: z.string(),
    created_at: z.string(),
    last_used_at: z.string().nullable(),
  }),
  active_jobs: z.number().int(),
  limits: z.object({
    retention_days: z.null().optional(),
    wait_timeout_max_ms: z.number().int(),
    max_active_jobs: z.number().int().nullable(),
  }),
});
export type JuiceMe = z.infer<typeof MeSchema>;

export const ErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    request_id: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export interface CreateGenerationRequest {
  prompt: string;
  model?: string;
  seed?: number;
  external_reference?: string;
  images?: string[];
  reference_ids?: string[];
  count?: number;
  wait?: 'none' | 'completed';
  wait_timeout_ms?: number;
}
