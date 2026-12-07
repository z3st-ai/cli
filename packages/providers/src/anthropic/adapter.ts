import Anthropic from '@anthropic-ai/sdk';
import { ZestError, type ContentPart, type Message, type Usage } from '@zest/core';
import type { ChatModel, ChatModelCapabilities, ChatRequest, ModelEvent, StopReason } from '../types.js';
import { anthropicCapabilities, anthropicProfile, effortFor, type AnthropicModelProfile } from './models.js';

type Params = Anthropic.Beta.Messages.MessageCreateParamsStreaming;
type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type ResponseBlock = Anthropic.Beta.Messages.BetaContentBlock;

export interface AnthropicAdapterOptions {
  model: string;
  /** Omit to let the SDK resolve ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile. */
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Reasoning effort; mapped to the nearest level the model accepts. Default "high". */
  effort?: string;
  /** Server-side refusal fallback. Default true where the model supports it. */
  refusalFallbacks?: boolean;
  /** Overrides from the user's model declarations. */
  capabilityOverrides?: Partial<ChatModelCapabilities>;
  /** Injected client (tests). */
  client?: Anthropic;
}

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Claude through the official SDK: a manual streaming turn, so the
 * agent can gate every tool call. Assistant content blocks (including signed
 * thinking blocks) are kept verbatim in `providerState` and replayed unchanged.
 */
export class AnthropicChatModel implements ChatModel {
  readonly provider = 'anthropic';
  readonly model: string;
  readonly capabilities: ChatModelCapabilities;
  readonly profile: AnthropicModelProfile;
  readonly #options: AnthropicAdapterOptions;
  #client: Anthropic | undefined;

  constructor(options: AnthropicAdapterOptions) {
    this.#options = options;
    this.model = options.model;
    this.profile = anthropicProfile(options.model);
    this.capabilities = { ...anthropicCapabilities(this.profile), ...options.capabilityOverrides };
    this.#client = options.client;
  }

  buildParams(request: ChatRequest): Params {
    const profile = this.profile;
    const effort = effortFor(profile, this.#options.effort ?? 'high');
    const useFallbacks = profile.serverFallbacks && this.#options.refusalFallbacks !== false;
    const tools = request.tools?.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
      eager_input_streaming: true,
    }));
    const maxTokens = Math.min(request.maxOutputTokens ?? 64_000, this.capabilities.maxOutputTokens);
    const outputConfig: Anthropic.Beta.Messages.BetaOutputConfig = {};
    if (effort) outputConfig.effort = effort;
    if (request.responseFormat) {
      outputConfig.format = { type: 'json_schema', schema: request.responseFormat.schema };
    }
    return {
      model: this.model,
      max_tokens: maxTokens,
      stream: true,
      system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
      messages: toAnthropicMessages(request.messages),
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(profile.adaptiveThinking ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
      ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
      ...(useFallbacks ? { fallbacks: 'default', betas: [FALLBACK_BETA] } : {}),
      cache_control: { type: 'ephemeral' },
    };
  }

  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ModelEvent> {
    const params = this.buildParams(request);
    const toolIds = new Map<number, string>();
    let final: Anthropic.Beta.Messages.BetaMessage;
    try {
      const client = this.#getClient();
      const stream = client.beta.messages.stream(params, signal ? { signal } : {});
      for await (const event of stream) {
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          toolIds.set(event.index, event.content_block.id);
          yield { type: 'tool_call_start', id: event.content_block.id, name: event.content_block.name };
        } else if (event.type === 'content_block_delta') {
          const d = event.delta;
          if (d.type === 'text_delta') yield { type: 'text_delta', text: d.text };
          else if (d.type === 'thinking_delta') yield { type: 'reasoning_delta', text: d.thinking };
          else if (d.type === 'input_json_delta') {
            const id = toolIds.get(event.index);
            if (id) yield { type: 'tool_call_delta', id, partialJson: d.partial_json };
          }
        }
      }
      final = await stream.finalMessage();
    } catch (error) {
      throw mapAnthropicError(error, signal);
    }
    yield toCompleteEvent(final, this.model);
  }

  /** GET /v1/models/{model}: free, and checks both the credential and the model id. */
  async verify(signal?: AbortSignal): Promise<string> {
    try {
      const info = await this.#getClient().models.retrieve(this.model, {}, signal ? { signal } : {});
      return `${info.display_name ?? info.id} is available`;
    } catch (error) {
      throw mapAnthropicError(error, signal);
    }
  }

  #getClient(): Anthropic {
    if (!this.#client) {
      this.#client = new Anthropic({
        ...(this.#options.apiKey ? { apiKey: this.#options.apiKey } : {}),
        ...(this.#options.baseUrl ? { baseURL: this.#options.baseUrl } : {}),
        ...(this.#options.headers ? { defaultHeaders: this.#options.headers } : {}),
        maxRetries: 2,
        timeout: this.#options.timeoutMs ?? 10 * 60_000,
      });
    }
    return this.#client;
  }
}

/** Converts neutral messages to Anthropic params. Tool results go first in their user message. */
export function toAnthropicMessages(messages: Message[]): MessageParam[] {
  return messages.map((m): MessageParam => {
    if (m.role === 'assistant') {
      if (m.providerState?.provider === 'anthropic' && Array.isArray(m.providerState.data)) {
        // Verbatim replay, including thinking blocks the API checks.
        return { role: 'assistant', content: m.providerState.data as BlockParam[] };
      }
      const content: BlockParam[] = [];
      for (const part of m.content) {
        if (part.type === 'text' && part.text) content.push({ type: 'text', text: part.text });
        else if (part.type === 'tool_call') content.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input ?? {} });
      }
      return { role: 'assistant', content: content.length > 0 ? content : [{ type: 'text', text: '(no content)' }] };
    }
    const results: BlockParam[] = [];
    const rest: BlockParam[] = [];
    for (const part of m.content) {
      if (part.type === 'tool_result') {
        results.push({
          type: 'tool_result',
          tool_use_id: part.callId,
          content: part.content.map((c) => (c.type === 'text' ? { type: 'text' as const, text: c.text } : imageBlock(c))),
          ...(part.isError ? { is_error: true } : {}),
        });
      } else if (part.type === 'text') {
        rest.push({ type: 'text', text: part.text });
      } else if (part.type === 'image') {
        rest.push(imageBlock(part));
      }
    }
    return { role: 'user', content: [...results, ...rest] };
  });
}

function imageBlock(part: Extract<ContentPart, { type: 'image' }>): Anthropic.Beta.Messages.BetaImageBlockParam {
  return part.source.kind === 'base64'
    ? { type: 'image', source: { type: 'base64', media_type: part.source.mediaType, data: part.source.data } }
    : { type: 'image', source: { type: 'url', url: part.source.url } };
}

export function toCompleteEvent(final: Anthropic.Beta.Messages.BetaMessage, requestedModel: string): Extract<ModelEvent, { type: 'message_complete' }> {
  const content: ContentPart[] = [];
  for (const block of final.content as ResponseBlock[]) {
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
    else if (block.type === 'thinking' && block.thinking) content.push({ type: 'reasoning', text: block.thinking });
    else if (block.type === 'tool_use') content.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
  }
  const u = final.usage;
  const usage: Usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
  if (u.cache_read_input_tokens != null) usage.cacheReadTokens = u.cache_read_input_tokens;
  if (u.cache_creation_input_tokens != null) usage.cacheWriteTokens = u.cache_creation_input_tokens;
  const stopReason = mapStopReason(final.stop_reason);
  const details = final.stop_details;
  return {
    type: 'message_complete',
    message: { role: 'assistant', content, providerState: { provider: 'anthropic', model: final.model || requestedModel, data: final.content } },
    stopReason,
    usage,
    model: final.model || requestedModel,
    ...(stopReason === 'refusal'
      ? { refusal: { category: details?.category ?? null, ...(details?.explanation ? { explanation: details.explanation } : {}) } }
      : {}),
  };
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'refusal':
      return 'refusal';
    case 'pause_turn':
      return 'pause';
    case 'model_context_window_exceeded':
      return 'context_exceeded';
    default:
      return 'other';
  }
}

/** Typed SDK errors → ZestError, most specific first (never by message text). */
export function mapAnthropicError(error: unknown, signal?: AbortSignal): ZestError {
  if (error instanceof ZestError) return error;
  if (signal?.aborted || error instanceof Anthropic.APIUserAbortError) {
    return new ZestError('cancelled', 'The request was cancelled.', { cause: error });
  }
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ZestError('auth_failed', `Anthropic: ${error.message}`, {
      cause: error,
      hint: 'Run `ant auth login` or set ANTHROPIC_API_KEY (or `zest auth anthropic`).',
    });
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new ZestError('not_found', `Anthropic: ${error.message}`, { cause: error, hint: 'Check the model id (see `zest models`).' });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ZestError('rate_limited', `Anthropic: ${error.message}`, { cause: error, retryable: true });
  }
  if (error instanceof Anthropic.BadRequestError || error instanceof Anthropic.UnprocessableEntityError) {
    return new ZestError('invalid_request', `Anthropic: ${error.message}`, { cause: error });
  }
  if (error instanceof Anthropic.InternalServerError) {
    return new ZestError('provider_unavailable', `Anthropic: ${error.message}`, { cause: error, retryable: true });
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ZestError('timeout', 'Anthropic request timed out.', { cause: error, retryable: true });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ZestError('provider_unavailable', `Could not reach Anthropic: ${error.message}`, { cause: error, retryable: true });
  }
  if (error instanceof Anthropic.APIError) {
    return new ZestError('provider_error', `Anthropic: ${error.message}`, { cause: error, retryable: (error.status ?? 0) >= 500 });
  }
  // Not an API error: a dropped stream, or tool input JSON the SDK could not parse.
  // Re-issuing the same turn is the documented recovery.
  const message = error instanceof Error ? error.message : String(error);
  return new ZestError('provider_error', `Anthropic stream failed: ${message}`, { cause: error, retryable: true });
}
