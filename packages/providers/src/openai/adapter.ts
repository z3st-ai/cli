import { ZestError, type ContentPart, type Message, type Usage } from '@zest/core';
import { STREAM_IDLE_MS, errorMessageFromBody, genericStatusError, httpRequest, parseSse } from '../http.js';
import type { ChatModel, ChatModelCapabilities, ChatRequest, ModelEvent, StopReason } from '../types.js';

export interface OpenAICompatibleOptions {
  /** Provider id from configuration, used in messages and errors. */
  providerId: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  capabilities?: Partial<ChatModelCapabilities>;
  fetchImpl?: typeof fetch;
}

/**
 * Defaults when the user declares nothing. Context limits are conservative on
 * purpose: Zest cannot know a custom endpoint's model, and underestimating only
 * makes the context manager compact earlier.
 */
export function openAICompatibleDefaults(baseUrl: string): ChatModelCapabilities {
  const official = isOfficialOpenAI(baseUrl);
  return {
    streaming: true,
    toolCalling: true,
    imageInput: official,
    structuredOutput: official,
    reasoning: false,
    contextWindow: official ? 128_000 : 32_000,
    maxOutputTokens: official ? 16_000 : 4096,
  };
}

function isOfficialOpenAI(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

/** Chat Completions over SSE, for OpenAI and compatible servers (custom HTTP providers). */
export class OpenAICompatibleChatModel implements ChatModel {
  readonly provider: string;
  readonly model: string;
  readonly capabilities: ChatModelCapabilities;
  readonly #options: OpenAICompatibleOptions;

  constructor(options: OpenAICompatibleOptions) {
    this.#options = options;
    this.provider = options.providerId;
    this.model = options.model;
    this.capabilities = { ...openAICompatibleDefaults(options.baseUrl), ...options.capabilities };
  }

  buildBody(request: ChatRequest): Record<string, unknown> {
    const maxTokens = Math.min(request.maxOutputTokens ?? this.capabilities.maxOutputTokens, this.capabilities.maxOutputTokens);
    return {
      model: this.model,
      messages: toOpenAIMessages(request.system, request.messages, this.capabilities.imageInput),
      stream: true,
      stream_options: { include_usage: true },
      ...(isOfficialOpenAI(this.#options.baseUrl) ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      ...(request.tools?.length && this.capabilities.toolCalling
        ? { tools: request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
        : {}),
      ...(request.responseFormat && this.capabilities.structuredOutput
        ? { response_format: { type: 'json_schema', json_schema: { name: request.responseFormat.name, schema: request.responseFormat.schema } } }
        : {}),
    };
  }

  /** GET {baseUrl}/models: free on OpenAI and most compatible servers; checks the key and lists the model. */
  async verify(signal?: AbortSignal): Promise<string> {
    const url = `${this.#options.baseUrl.replace(/\/+$/, '')}/models`;
    const response = await httpRequest(url, {
      headers: { ...(this.#options.apiKey ? { authorization: `Bearer ${this.#options.apiKey}` } : {}), ...this.#options.headers },
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
      toError: (res, body) => genericStatusError(this.provider, res.status, errorMessageFromBody(body)),
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    });
    const body = (await response.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }> };
    const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
    if (ids.length > 0 && !ids.includes(this.model)) {
      throw new ZestError('not_found', `${this.provider} does not list the model "${this.model}".`, { hint: `Available: ${ids.slice(0, 20).join(', ')}${ids.length > 20 ? ', …' : ''}` });
    }
    return ids.length > 0 ? `${this.model} is listed` : 'the endpoint answered (it does not list models)';
  }

  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ModelEvent> {
    const url = `${this.#options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const retries: Array<{ attempt: number; delayMs: number; reason: string }> = [];
    const response = await httpRequest(url, {
      body: this.buildBody(request),
      headers: {
        accept: 'text/event-stream',
        ...(this.#options.apiKey ? { authorization: `Bearer ${this.#options.apiKey}` } : {}),
        ...this.#options.headers,
      },
      ...(signal ? { signal } : {}),
      timeoutMs: this.#options.timeoutMs ?? 120_000,
      streaming: true,
      toError: (res, body) => genericStatusError(this.provider, res.status, errorMessageFromBody(body)),
      onRetry: (r) => retries.push(r),
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    });
    for (const r of retries) yield { type: 'retry', ...r };
    if (!response.body) throw new ZestError('provider_error', `${this.provider} returned an empty stream.`);

    let text = '';
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finish: string | null = null;
    let usage: Usage = {};
    let model = this.model;

    for await (const event of parseSse(response.body, signal, { idleTimeoutMs: STREAM_IDLE_MS })) {
      if (event.data === '[DONE]') break;
      let chunk: OpenAIChunk;
      try {
        chunk = JSON.parse(event.data) as OpenAIChunk;
      } catch {
        continue;
      }
      if (chunk.error) throw genericStatusError(this.provider, 500, chunk.error.message ?? 'stream error');
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = mapUsage(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        yield { type: 'text_delta', text: delta.content };
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = tc.index ?? 0;
        let call = calls.get(index);
        if (!call) {
          call = { id: tc.id ?? `call_${index}`, name: tc.function?.name ?? '', args: '' };
          calls.set(index, call);
          yield { type: 'tool_call_start', id: call.id, name: call.name };
        }
        if (tc.function?.arguments) {
          call.args += tc.function.arguments;
          yield { type: 'tool_call_delta', id: call.id, partialJson: tc.function.arguments };
        }
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }

    const content: ContentPart[] = [];
    if (text) content.push({ type: 'text', text });
    for (const call of [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c)) {
      content.push({ type: 'tool_call', id: call.id, name: call.name, input: parseArgs(call.args) });
    }
    const stopReason = mapFinish(finish, calls.size > 0);
    yield {
      type: 'message_complete',
      message: { role: 'assistant', content },
      stopReason,
      usage,
      model,
      ...(stopReason === 'refusal' ? { refusal: { category: 'content_filter' } } : {}),
    };
  }
}

interface OpenAIChunk {
  model?: string;
  error?: { message?: string };
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
    finish_reason?: string | null;
  }>;
}

function mapUsage(u: NonNullable<OpenAIChunk['usage']>): Usage {
  const usage: Usage = {};
  if (u.prompt_tokens !== undefined) usage.inputTokens = u.prompt_tokens;
  if (u.completion_tokens !== undefined) usage.outputTokens = u.completion_tokens;
  if (u.prompt_tokens_details?.cached_tokens !== undefined) usage.cacheReadTokens = u.prompt_tokens_details.cached_tokens;
  return usage;
}

function mapFinish(reason: string | null, hasCalls: boolean): StopReason {
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'content_filter') return 'refusal';
  if (reason === 'stop') return hasCalls ? 'tool_use' : 'end_turn';
  return hasCalls ? 'tool_use' : reason === null ? 'end_turn' : 'other';
}

/** Arguments that are not valid JSON are passed on as a string, so input validation reports them. */
function parseArgs(args: string): unknown {
  if (args.trim() === '') return {};
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}

export function toOpenAIMessages(system: string, messages: Message[], imageInput: boolean): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
      const calls = m.content.filter((p): p is Extract<ContentPart, { type: 'tool_call' }> => p.type === 'tool_call');
      out.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length > 0
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } })) }
          : {}),
      });
      continue;
    }
    const toolImages: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
    const userParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
    for (const part of m.content) {
      if (part.type === 'tool_result') {
        const textOut = part.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
        out.push({ role: 'tool', tool_call_id: part.callId, content: (part.isError ? 'ERROR: ' : '') + (textOut || '(no output)') });
        for (const c of part.content) if (c.type === 'image') toolImages.push(imageUrlPart(c));
      } else if (part.type === 'text') {
        userParts.push({ type: 'text', text: part.text });
      } else if (part.type === 'image') {
        if (imageInput) userParts.push(imageUrlPart(part));
        else userParts.push({ type: 'text', text: `[image omitted: ${part.label ?? 'this model does not accept images'}]` });
      }
    }
    if (toolImages.length > 0) {
      if (imageInput) userParts.unshift({ type: 'text', text: 'Images returned by the tool calls above:' }, ...toolImages);
      else userParts.unshift({ type: 'text', text: `[${toolImages.length} tool image(s) omitted: this model does not accept images]` });
    }
    if (userParts.length > 0) {
      const onlyText = userParts.every((p) => p.type === 'text');
      out.push({ role: 'user', content: onlyText ? userParts.map((p) => (p as { text: string }).text).join('\n') : userParts });
    }
  }
  return out;
}

function imageUrlPart(part: Extract<ContentPart, { type: 'image' }>): { type: 'image_url'; image_url: { url: string } } {
  const url = part.source.kind === 'base64' ? `data:${part.source.mediaType};base64,${part.source.data}` : part.source.url;
  return { type: 'image_url', image_url: { url } };
}
