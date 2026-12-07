import { ZestError, type ContentPart, type JsonSchema, type Message, type Usage } from '@zest/core';
import { STREAM_IDLE_MS, errorMessageFromBody, genericStatusError, httpRequest, parseSse } from '../http.js';
import type { ChatModel, ChatModelCapabilities, ChatRequest, ModelEvent, StopReason } from '../types.js';

/**
 * Google Gemini through the generateContent REST API (documented as legacy but
 * supported; the newer Interactions API is not used yet). It relies only on what
 * Google documents:
 * `x-goog-api-key` header, `:streamGenerateContent?alt=sse`,
 * `tools[].functionDeclarations[].parameters`, functionCall {name,id,args},
 * functionResponse {name,id,response} in a "user" content, and thought
 * signatures that must be returned inside their original part, never merged.
 */

export interface GeminiOptions {
  providerId: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  capabilities?: Partial<ChatModelCapabilities>;
  fetchImpl?: typeof fetch;
}

const SYNTHETIC_ID_PREFIX = 'zest_gemini_call_';

export const GEMINI_DEFAULTS: ChatModelCapabilities = {
  streaming: true,
  toolCalling: true,
  imageInput: true,
  structuredOutput: false,
  reasoning: true,
  contextWindow: 128_000,
  maxOutputTokens: 32_000,
};

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; id?: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; id?: string; response: Record<string, unknown> };
}
interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}
interface GeminiChunk {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number };
  promptFeedback?: { blockReason?: string };
  modelVersion?: string;
  error?: { message?: string; code?: number };
}

export class GeminiChatModel implements ChatModel {
  readonly provider: string;
  readonly model: string;
  readonly capabilities: ChatModelCapabilities;
  readonly #options: GeminiOptions;

  constructor(options: GeminiOptions) {
    if (!options.apiKey) {
      throw new ZestError('credentials_missing', 'No Gemini API key is configured.', { hint: 'Set GEMINI_API_KEY, or run `zest auth gemini`.' });
    }
    this.#options = options;
    this.provider = options.providerId;
    this.model = options.model;
    this.capabilities = { ...GEMINI_DEFAULTS, ...options.capabilities };
  }

  buildBody(request: ChatRequest): Record<string, unknown> {
    return {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: toGeminiContents(request.messages),
      ...(request.tools?.length
        ? {
            tools: [
              {
                functionDeclarations: request.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: toGeminiSchema(t.inputSchema),
                })),
              },
            ],
          }
        : {}),
      generationConfig: { maxOutputTokens: Math.min(request.maxOutputTokens ?? this.capabilities.maxOutputTokens, this.capabilities.maxOutputTokens) },
    };
  }

  /** GET {baseUrl}/models/{model}: free; checks the key and the model id. */
  async verify(signal?: AbortSignal): Promise<string> {
    const base = this.#options.baseUrl.replace(/\/+$/, '');
    const response = await httpRequest(`${base}/models/${encodeURIComponent(this.model)}`, {
      headers: { 'x-goog-api-key': this.#options.apiKey, ...this.#options.headers },
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
      toError: (res, body) => genericStatusError('Gemini', res.status, errorMessageFromBody(body)),
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    });
    const body = (await response.json().catch(() => ({}))) as { displayName?: unknown };
    return `${typeof body.displayName === 'string' ? body.displayName : this.model} is available`;
  }

  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ModelEvent> {
    const base = this.#options.baseUrl.replace(/\/+$/, '');
    const url = `${base}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const response = await httpRequest(url, {
      body: this.buildBody(request),
      headers: { 'x-goog-api-key': this.#options.apiKey, accept: 'text/event-stream', ...this.#options.headers },
      ...(signal ? { signal } : {}),
      timeoutMs: this.#options.timeoutMs ?? 120_000,
      streaming: true,
      toError: (res, body) => genericStatusError('Gemini', res.status, errorMessageFromBody(body)),
      ...(this.#options.fetchImpl ? { fetchImpl: this.#options.fetchImpl } : {}),
    });
    if (!response.body) throw new ZestError('provider_error', 'Gemini returned an empty stream.');

    const parts: GeminiPart[] = [];
    let finish: string | undefined;
    let blocked: string | undefined;
    let usage: Usage = {};
    let model = this.model;
    let callCounter = 0;
    const callIds: string[] = [];

    for await (const event of parseSse(response.body, signal, { idleTimeoutMs: STREAM_IDLE_MS })) {
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(event.data) as GeminiChunk;
      } catch {
        continue;
      }
      if (chunk.error) throw genericStatusError('Gemini', chunk.error.code ?? 500, chunk.error.message ?? 'stream error');
      if (chunk.modelVersion) model = chunk.modelVersion;
      if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
      if (chunk.usageMetadata) usage = mapUsage(chunk.usageMetadata);
      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) finish = candidate.finishReason;
      for (const part of candidate?.content?.parts ?? []) {
        if (part.functionCall) {
          // The part is kept exactly as received (it may carry a thought signature);
          // a call without an id gets a local one that is never sent back to Gemini.
          const id = part.functionCall.id ?? `${SYNTHETIC_ID_PREFIX}${++callCounter}`;
          parts.push({ ...part });
          callIds.push(id);
          yield { type: 'tool_call_start', id, name: part.functionCall.name };
          continue;
        }
        if (typeof part.text === 'string') {
          yield part.thought ? { type: 'reasoning_delta', text: part.text } : { type: 'text_delta', text: part.text };
        }
        appendPart(parts, part);
      }
    }

    const content: ContentPart[] = [];
    let text = '';
    let reasoning = '';
    let callIndex = 0;
    for (const p of parts) {
      if (p.functionCall) {
        if (text) content.push({ type: 'text', text });
        text = '';
        const id = callIds[callIndex++] as string;
        content.push({ type: 'tool_call', id, name: p.functionCall.name, input: p.functionCall.args ?? {} });
      } else if (typeof p.text === 'string') {
        if (p.thought) reasoning += p.text;
        else text += p.text;
      }
    }
    if (text) content.push({ type: 'text', text });
    if (reasoning) content.unshift({ type: 'reasoning', text: reasoning });

    const hasCalls = content.some((c) => c.type === 'tool_call');
    const stopReason = blocked ? 'refusal' : mapFinish(finish, hasCalls);
    yield {
      type: 'message_complete',
      message: { role: 'assistant', content, providerState: { provider: 'gemini', model, data: parts } },
      stopReason,
      usage,
      model,
      ...(stopReason === 'refusal' ? { refusal: { category: blocked ?? finish ?? null } } : {}),
    };
  }
}

/**
 * Streaming splits text across chunks. Consecutive plain text parts are
 * joined, but a part carrying a thought signature is never merged with
 * another part (Gemini docs), and thought text is not merged with answer text.
 */
function appendPart(parts: GeminiPart[], part: GeminiPart): void {
  const last = parts.at(-1);
  const mergeable = (p: GeminiPart | undefined): p is GeminiPart =>
    p !== undefined && typeof p.text === 'string' && !p.thoughtSignature && !p.functionCall && !p.inlineData;
  if (mergeable(last) && mergeable(part) && Boolean(last.thought) === Boolean(part.thought)) {
    last.text = (last.text ?? '') + (part.text ?? '');
    return;
  }
  parts.push({ ...part });
}

function mapUsage(u: NonNullable<GeminiChunk['usageMetadata']>): Usage {
  const usage: Usage = {};
  if (u.promptTokenCount !== undefined) usage.inputTokens = u.promptTokenCount;
  if (u.candidatesTokenCount !== undefined || u.thoughtsTokenCount !== undefined) {
    usage.outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  }
  if (u.cachedContentTokenCount !== undefined) usage.cacheReadTokens = u.cachedContentTokenCount;
  return usage;
}

function mapFinish(reason: string | undefined, hasCalls: boolean): StopReason {
  switch (reason) {
    case undefined:
    case 'STOP':
      return hasCalls ? 'tool_use' : 'end_turn';
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return 'refusal';
    default:
      return hasCalls ? 'tool_use' : 'other';
  }
}

export function toGeminiContents(messages: Message[]): GeminiContent[] {
  const callNames = new Map<string, string>();
  const out: GeminiContent[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const p of m.content) if (p.type === 'tool_call') callNames.set(p.id, p.name);
      if (m.providerState?.provider === 'gemini' && Array.isArray(m.providerState.data)) {
        out.push({ role: 'model', parts: m.providerState.data as GeminiPart[] });
        continue;
      }
      const parts: GeminiPart[] = [];
      for (const p of m.content) {
        if (p.type === 'text' && p.text) parts.push({ text: p.text });
        else if (p.type === 'tool_call') {
          parts.push({
            functionCall: {
              name: p.name,
              ...(p.id.startsWith(SYNTHETIC_ID_PREFIX) ? {} : { id: p.id }),
              args: (p.input ?? {}) as Record<string, unknown>,
            },
          });
        }
      }
      out.push({ role: 'model', parts: parts.length > 0 ? parts : [{ text: '(no content)' }] });
      continue;
    }
    const parts: GeminiPart[] = [];
    for (const p of m.content) {
      if (p.type === 'tool_result') {
        const text = p.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
        parts.push({
          functionResponse: {
            name: callNames.get(p.callId) ?? 'tool',
            ...(p.callId.startsWith(SYNTHETIC_ID_PREFIX) ? {} : { id: p.callId }),
            response: p.isError ? { error: text } : { output: text },
          },
        });
        for (const c of p.content) if (c.type === 'image') parts.push(imagePart(c));
      } else if (p.type === 'text') {
        parts.push({ text: p.text });
      } else if (p.type === 'image') {
        parts.push(imagePart(p));
      }
    }
    if (parts.length > 0) out.push({ role: 'user', parts });
  }
  return out;
}

function imagePart(part: Extract<ContentPart, { type: 'image' }>): GeminiPart {
  if (part.source.kind === 'base64') return { inlineData: { mimeType: part.source.mediaType, data: part.source.data } };
  // generateContent takes remote files through fileData/fileUri (Files API); a plain https URL is referenced as text.
  return { text: `[image: ${part.source.url}]` };
}

const SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'properties',
  'required',
  'items',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'anyOf',
  'default',
  'title',
]);

/** Reduces JSON Schema to the OpenAPI subset `parameters` accepts. */
export function toGeminiSchema(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  const src = { ...schema };
  if ('const' in src) {
    src.enum = [src.const];
    delete src.const;
  }
  if (Array.isArray(src.oneOf) && !src.anyOf) src.anyOf = src.oneOf;
  if (Array.isArray(src.type)) {
    const types = (src.type as unknown[]).filter((t) => t !== 'null');
    if (types.length < (src.type as unknown[]).length) out.nullable = true;
    src.type = types[0];
  }
  for (const [key, value] of Object.entries(src)) {
    if (!SCHEMA_KEYS.has(key) || value === undefined) continue;
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value as Record<string, JsonSchema>).map(([k, v]) => [k, toGeminiSchema(v)]));
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = toGeminiSchema(value as JsonSchema);
    } else if (key === 'anyOf' && Array.isArray(value)) {
      out.anyOf = (value as JsonSchema[]).map(toGeminiSchema);
    } else {
      out[key] = value;
    }
  }
  return out;
}
