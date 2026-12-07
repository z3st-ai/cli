import type { JsonSchema, Message, ToolSpec, Usage } from '@zest/core';

/**
 * What a chat model can actually do. Adapters declare these from documented
 * behavior; users can override them for endpoints Zest cannot know (custom HTTP).
 * The registry refuses a role assignment whose model lacks a required capability.
 */
export interface ChatModelCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  imageInput: boolean;
  structuredOutput: boolean;
  /** Returns reasoning summaries and/or opaque reasoning state. */
  reasoning: boolean;
  /** Total context window in tokens. */
  contextWindow: number;
  maxOutputTokens: number;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'stop_sequence' | 'pause' | 'context_exceeded' | 'other';

export interface ChatRequest {
  /** Kept byte-stable across turns so providers can cache the prefix. */
  system: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxOutputTokens?: number;
  /** Ask for a JSON object matching this schema (only when `capabilities.structuredOutput`). */
  responseFormat?: { name: string; schema: JsonSchema };
}

export type ModelEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_delta'; id: string; partialJson: string }
  | { type: 'retry'; attempt: number; delayMs: number; reason: string }
  | { type: 'message_complete'; message: Message; stopReason: StopReason; usage: Usage; model: string; refusal?: { category: string | null; explanation?: string } };

/** A conversational model with optional tool calling. */
export interface ChatModel {
  readonly provider: string;
  readonly model: string;
  readonly capabilities: ChatModelCapabilities;
  /**
   * Streams one assistant turn. The stream always ends with exactly one
   * `message_complete` event, or throws a ZestError (`rate_limited`,
   * `auth_failed`, `provider_unavailable`, `invalid_request`, `cancelled`, …).
   */
  stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ModelEvent>;
  /**
   * Checks the credential and the model with a free metadata request (no
   * generation). Resolves with a short description; throws a ZestError
   * (`auth_failed`, `not_found`, …) otherwise.
   */
  verify?(signal?: AbortSignal): Promise<string>;
}

// ---------------------------------------------------------------------------
// Design generators: any chat model (through ChatDesignGenerator) or a
// dedicated design service (Juice-1). The design pipeline and the
// generate_design tool work with either.

export interface DesignGeneratorCapabilities {
  maxPromptChars: number;
  /** Reference images per request (https or data URLs). 0 when unsupported. */
  maxImages: number;
  /** Earlier generations the model can build on, by id. 0 when unsupported. */
  maxReferences: number;
  /** Earlier pages the model can build on, passed as HTML (`referenceHtml`). Absent or 0 when unsupported. */
  maxReferenceDocuments?: number;
  /** Separate designs from one brief. */
  maxVariants: number;
  seed: boolean;
  /** Server-side cancellation of a running job. */
  cancellation: boolean;
  /** The result streams (chat models); false for job services observed by polling (Juice-1). */
  streaming: boolean;
}

export interface DesignBrief {
  prompt: string;
  /** https URLs or data URLs (data:image/png;base64,…). */
  images?: string[];
  /** Ids of earlier completed generations to build on. */
  referenceIds?: string[];
  /** Earlier pages to build on, as HTML, for generators with `maxReferenceDocuments`. */
  referenceHtml?: string[];
  variants?: number;
  seed?: number;
}

export interface DesignProgress {
  generationId: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'canceled';
  /** Human-readable stage, e.g. "page: processing · images 3/8". */
  detail: string;
  elapsedMs: number;
}

export interface DesignAsset {
  url: string;
  width: number;
  height: number;
  alt: string;
  contentType: string;
  bytes: number;
}

export interface DesignArtifact {
  generationId: string;
  provider: string;
  model: string;
  title: string | null;
  /** One self-contained HTML document. */
  html: string;
  assets: DesignAsset[];
  seed: number | null;
  usage: Usage;
  warnings: string[];
  durationMs: number;
}

export interface DesignGenerateOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DesignProgress) => void;
  /** Reuse to make a retried call return the same job(s) instead of new ones. */
  idempotencyKey?: string;
}

/** Turns a design brief into finished HTML pages. */
export interface DesignGenerator {
  readonly provider: string;
  readonly model: string;
  readonly capabilities: DesignGeneratorCapabilities;
  /** Generates the page(s) (for job services: creates the jobs and follows them) and returns one artifact per variant. */
  generate(brief: DesignBrief, options?: DesignGenerateOptions): Promise<DesignArtifact[]>;
  /** Checks the credential and the model without generating anything (free). */
  verify?(signal?: AbortSignal): Promise<string>;
}

/** Collects a stream to its final event; forwards every event to `onEvent`. */
export async function completeTurn(
  model: ChatModel,
  request: ChatRequest,
  signal?: AbortSignal,
  onEvent?: (event: ModelEvent) => void,
): Promise<Extract<ModelEvent, { type: 'message_complete' }>> {
  let final: Extract<ModelEvent, { type: 'message_complete' }> | undefined;
  for await (const event of model.stream(request, signal)) {
    onEvent?.(event);
    if (event.type === 'message_complete') final = event;
  }
  if (!final) throw new Error(`${model.provider} stream ended without a final message.`);
  return final;
}
