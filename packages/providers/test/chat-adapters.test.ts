import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import type { Message } from '@zest/core';
import {
  AnthropicChatModel,
  GeminiChatModel,
  OpenAICompatibleChatModel,
  checkRoleCapabilities,
  completeTurn,
  createChatModel,
  effortFor,
  anthropicProfile,
  mapAnthropicError,
  httpRequest,
  parseSse,
  toAnthropicMessages,
  toGeminiSchema,
  type ModelEvent,
} from '@zest/providers';

/** A fetch that answers every request with the given SSE chunks, recording request bodies. */
function sseFetch(chunks: string[], status = 200): { fetch: typeof fetch; bodies: unknown[]; urls: string[]; headers: Headers[] } {
  const bodies: unknown[] = [];
  const urls: string[] = [];
  const headers: Headers[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    urls.push(String(input instanceof Request ? input.url : input));
    headers.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
    const raw = init?.body ?? (input instanceof Request ? await input.text() : undefined);
    bodies.push(typeof raw === 'string' ? JSON.parse(raw) : raw);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_test' } });
  };
  return { fetch: impl as typeof fetch, bodies, urls, headers };
}

function streamOf(text: string, pieces: number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      let offset = 0;
      for (const size of pieces) {
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      }
      if (offset < bytes.length) controller.enqueue(bytes.slice(offset));
      controller.close();
    },
  });
}

async function collect(model: { stream: (r: never) => AsyncIterable<ModelEvent> }, request: unknown): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const e of model.stream(request as never)) events.push(e);
  return events;
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('parseSse', () => {
  it('handles events split at every byte, CRLF, comments and multi-line data', async () => {
    const text = ': keep-alive\r\nevent: a\r\ndata: {"x":"héllo"}\r\n\r\ndata: line1\ndata: line2\n\ndata: last';
    for (const size of [1, 2, 3, 7]) {
      const pieces = Array.from({ length: Math.ceil(text.length * 2) }, () => size);
      const out = [];
      for await (const e of parseSse(streamOf(text, pieces))) out.push(e);
      expect(out).toEqual([
        { event: 'a', data: '{"x":"héllo"}' },
        { event: undefined, data: 'line1\nline2' },
        { event: undefined, data: 'last' },
      ]);
    }
  });
});

describe('stream timeouts', () => {
  const slowBody = (delayMs: number): ReadableStream<Uint8Array> =>
    new ReadableStream({
      async start(controller) {
        await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(new TextEncoder().encode('data: late\n\n'));
        controller.close();
      },
    });

  it('fails a stalled stream after the idle limit', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    const consume = async (): Promise<void> => {
      for await (const _ of parseSse(stalled, undefined, { idleTimeoutMs: 30 })) void _;
    };
    await expect(consume()).rejects.toMatchObject({ code: 'timeout', retryable: true });
  });

  it('applies the request timeout to headers only when streaming', async () => {
    const fetchImpl = (async () => new Response(slowBody(80), { status: 200 })) as typeof fetch;
    const response = await httpRequest('http://x/stream', { timeoutMs: 20, streaming: true, fetchImpl, toError: () => new Error('x') as never });
    const events = [];
    for await (const e of parseSse(response.body!)) events.push(e.data);
    expect(events).toEqual(['late']);
  });

  it('still cancels a stream when the caller aborts', async () => {
    const controller = new AbortController();
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const response = await httpRequest('http://x/stream', { timeoutMs: 1000, streaming: true, signal: controller.signal, fetchImpl, toError: () => new Error('x') as never });
    setTimeout(() => controller.abort(), 10);
    const consume = async (): Promise<void> => {
      for await (const _ of parseSse(response.body!, controller.signal)) void _;
    };
    await expect(consume()).rejects.toBeTruthy();
  });
});

describe('Anthropic adapter', () => {
  const tools = [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];

  it('builds requests with adaptive thinking, effort, refusal fallbacks, caching and eager tool streaming', () => {
    const opus = new AnthropicChatModel({ model: 'claude-opus-5-5', apiKey: 'sk-ant-test-000000000000' });
    const params = opus.buildParams({ system: 'SYS', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools });
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 64_000,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'high' },
      fallbacks: 'default',
      betas: ['server-side-fallback-2026-07-01'],
      system: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }],
      cache_control: { type: 'ephemeral' },
    });
    expect(params.tools?.[0]).toMatchObject({ name: 'read_file', eager_input_streaming: true });
    expect(params).not.toHaveProperty('tool_choice');

    const haiku = new AnthropicChatModel({ model: 'claude-haiku-4-5', apiKey: 'sk-ant-test-000000000000' });
    const hp = haiku.buildParams({ system: 's', messages: [] });
    expect(hp).not.toHaveProperty('thinking');
    expect(hp).not.toHaveProperty('output_config');
    expect(hp).not.toHaveProperty('fallbacks');

    const noFallback = new AnthropicChatModel({ model: 'claude-opus-5-5', apiKey: 'x', refusalFallbacks: false });
    expect(noFallback.buildParams({ system: 's', messages: [] })).not.toHaveProperty('fallbacks');
  });

  it('maps effort to the nearest supported level', () => {
    expect(effortFor(anthropicProfile('claude-sonnet-4-6'), 'xhigh')).toBe('high');
    expect(effortFor(anthropicProfile('claude-opus-5-5'), 'max')).toBe('max');
    expect(effortFor(anthropicProfile('claude-haiku-4-5'), 'high')).toBeUndefined();
  });

  it('puts tool results first and replays provider state verbatim', () => {
    const thinking = [{ type: 'thinking', thinking: 'secret plan', signature: 'sig-abc' }, { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a' } }];
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 't1', name: 'read_file', input: { path: 'a' } }],
        providerState: { provider: 'anthropic', model: 'claude-opus-5', data: thinking },
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'note' },
          { type: 'tool_result', callId: 't1', content: [{ type: 'text', text: 'file body' }, { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AAAA' } }] },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'from another provider' }], providerState: { provider: 'gemini', model: 'g', data: [] } },
    ];
    const out = toAnthropicMessages(messages);
    expect(out[1]).toEqual({ role: 'assistant', content: thinking });
    expect((out[2]!.content as Array<{ type: string }>).map((b) => b.type)).toEqual(['tool_result', 'text']);
    expect(out[2]!.content).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        tool_use_id: 't1',
        content: [{ type: 'text', text: 'file body' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
      }),
    );
    expect(out[3]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'from another provider' }] });
  });

  it('streams a recorded-shape SSE turn through the real SDK into events and a final message', async () => {
    const chunks = [
      sse('message_start', {
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } },
      }),
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Check the file.' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-xyz' } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading it.' } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
      sse('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"pa' } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'th":"src/app.tsx"}' } }),
      sse('content_block_stop', { type: 'content_block_stop', index: 2 }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } }),
      sse('message_stop', { type: 'message_stop' }),
    ];
    const f = sseFetch(chunks);
    const client = new Anthropic({ apiKey: 'sk-ant-test-0000000000000000', baseURL: 'http://anthropic.fixture', fetch: f.fetch, maxRetries: 0 });
    const model = new AnthropicChatModel({ model: 'claude-opus-5-5', client });
    const events = await collect(model, { system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }], tools });

    expect(events.filter((e) => e.type !== 'message_complete')).toEqual([
      { type: 'reasoning_delta', text: 'Check the file.' },
      { type: 'text_delta', text: 'Reading it.' },
      { type: 'tool_call_start', id: 'toolu_1', name: 'read_file' },
      { type: 'tool_call_delta', id: 'toolu_1', partialJson: '{"pa' },
      { type: 'tool_call_delta', id: 'toolu_1', partialJson: 'th":"src/app.tsx"}' },
    ]);
    const done = events.at(-1) as Extract<ModelEvent, { type: 'message_complete' }>;
    expect(done.stopReason).toBe('tool_use');
    expect(done.usage).toEqual({ inputTokens: 120, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(done.message.content).toEqual([
      { type: 'reasoning', text: 'Check the file.' },
      { type: 'text', text: 'Reading it.' },
      { type: 'tool_call', id: 'toolu_1', name: 'read_file', input: { path: 'src/app.tsx' } },
    ]);
    // The signed thinking block is preserved for replay.
    expect(done.message.providerState?.data).toContainEqual(expect.objectContaining({ type: 'thinking', signature: 'sig-xyz' }));
    expect(f.urls[0]).toContain('/v1/messages');
    expect(f.headers[0]!.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(f.bodies[0]).toMatchObject({ stream: true, fallbacks: 'default' });
  });

  it('reports refusals with their category', async () => {
    const chunks = [
      sse('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } }, usage: { output_tokens: 0 } }),
      sse('message_stop', { type: 'message_stop' }),
    ];
    const client = new Anthropic({ apiKey: 'sk-ant-test-0000000000000000', baseURL: 'http://anthropic.fixture', fetch: sseFetch(chunks).fetch, maxRetries: 0 });
    const done = await completeTurn(new AnthropicChatModel({ model: 'claude-opus-5-5', client }), { system: 's', messages: [] });
    expect(done.stopReason).toBe('refusal');
    expect(done.refusal?.category).toBe('cyber');
  });

  it('maps typed SDK errors, never by message', async () => {
    const client = new Anthropic({ apiKey: 'sk-ant-bad-00000000000000000', baseURL: 'http://anthropic.fixture', fetch: sseFetch(['{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'], 401).fetch, maxRetries: 0 });
    await expect(completeTurn(new AnthropicChatModel({ model: 'claude-opus-5-5', client }), { system: 's', messages: [] })).rejects.toMatchObject({
      code: 'auth_failed',
      hint: expect.stringContaining('ant auth login'),
    });
    expect(mapAnthropicError(new Error('stream dropped')).retryable).toBe(true);
  });
});

describe('OpenAI-compatible adapter', () => {
  it('assembles text and tool calls split across chunks, with usage', async () => {
    const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
    const f = sseFetch([
      data({ model: 'local-model', choices: [{ delta: { content: 'Hel' } }] }),
      data({ choices: [{ delta: { content: 'lo' } }] }),
      data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'list_directory', arguments: '{"pa' } }] } }] }),
      data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"."}' } }] } }] }),
      data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      data({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } }),
      'data: [DONE]\n\n',
    ]);
    const model = new OpenAICompatibleChatModel({ providerId: 'local', model: 'local-model', baseUrl: 'http://127.0.0.1:11434/v1', fetchImpl: f.fetch });
    const done = await completeTurn(model, {
      system: 'S',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'list_directory', description: 'd', inputSchema: { type: 'object' } }],
    });
    expect(done.message.content).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'tool_call', id: 'call_a', name: 'list_directory', input: { path: '.' } },
    ]);
    expect(done).toMatchObject({ stopReason: 'tool_use', usage: { inputTokens: 11, outputTokens: 7 }, model: 'local-model' });
    expect(f.urls[0]).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(f.bodies[0]).toMatchObject({ max_tokens: 4096, stream: true, messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }] });
    // Unknown endpoints get conservative declared capabilities.
    expect(model.capabilities).toMatchObject({ imageInput: false, contextWindow: 32_000 });
  });

  it('turns tool results into tool messages and respects declared image support', () => {
    const model = new OpenAICompatibleChatModel({ providerId: 'p', model: 'm', baseUrl: 'http://x/v1', capabilities: { imageInput: true } });
    const body = model.buildBody({
      system: 'S',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'browser_screenshot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'saved' }, { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'QQ==' } }] }] },
      ],
    });
    expect(body.messages).toEqual([
      { role: 'system', content: 'S' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'saved' },
      { role: 'user', content: [{ type: 'text', text: 'Images returned by the tool calls above:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } }] },
    ]);
  });
});

describe('Gemini adapter', () => {
  it('keeps thought signatures in their original parts and round-trips function calls', async () => {
    const data = (o: unknown): string => `data: ${JSON.stringify(o)}\r\n\r\n`;
    const f = sseFetch([
      data({ candidates: [{ content: { role: 'model', parts: [{ text: 'Plan: ', thought: true }] } }] }),
      data({ candidates: [{ content: { role: 'model', parts: [{ text: 'inspect.', thought: true }] } }] }),
      data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'inspect_project', args: { depth: 2 } }, thoughtSignature: 'SIG1' }] } }] }),
      data({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 3 }, modelVersion: 'gemini-x' }),
    ]);
    const model = new GeminiChatModel({ providerId: 'gemini', model: 'gemini-x', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIzaTestKey', fetchImpl: f.fetch });
    const done = await completeTurn(model, { system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    expect(f.urls[0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse');
    expect(f.headers[0]!.get('x-goog-api-key')).toBe('AIzaTestKey');
    expect(done.stopReason).toBe('tool_use');
    expect(done.usage).toEqual({ inputTokens: 9, outputTokens: 7 });
    const call = done.message.content.find((c) => c.type === 'tool_call') as { id: string; name: string; input: unknown };
    expect(call).toMatchObject({ name: 'inspect_project', input: { depth: 2 } });
    // Raw parts: thought text merged, the signed call kept separate and unmodified (no invented id).
    expect(done.message.providerState?.data).toEqual([
      { text: 'Plan: inspect.', thought: true },
      { functionCall: { name: 'inspect_project', args: { depth: 2 } }, thoughtSignature: 'SIG1' },
    ]);

    // Next turn: replay the model turn verbatim; the response carries no id because the call had none.
    const body = model.buildBody({
      system: 'S',
      messages: [done.message, { role: 'user', content: [{ type: 'tool_result', callId: call.id, content: [{ type: 'text', text: 'react app' }] }] }],
    }) as { contents: Array<{ role: string; parts: unknown[] }> };
    expect(body.contents[0]).toEqual({ role: 'model', parts: done.message.providerState?.data });
    expect(body.contents[1]).toEqual({ role: 'user', parts: [{ functionResponse: { name: 'inspect_project', response: { output: 'react app' } } }] });
  });

  it('reduces JSON Schema to the accepted subset', () => {
    expect(
      toGeminiSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: { mode: { const: 'fast' }, n: { type: ['integer', 'null'], minimum: 1 }, tags: { type: 'array', items: { type: 'string', maxLength: 5 } } },
        required: ['mode'],
      }),
    ).toEqual({
      type: 'object',
      properties: { mode: { enum: ['fast'] }, n: { nullable: true, type: 'integer', minimum: 1 }, tags: { type: 'array', items: { type: 'string', maxLength: 5 } } },
      required: ['mode'],
    });
  });
});

describe('registry', () => {
  it('creates chat models by type and gates roles on capabilities', () => {
    const local = createChatModel({ id: 'local', type: 'openai-compatible', baseUrl: 'http://x/v1', declarations: { tiny: { toolCalling: false } } }, 'tiny');
    expect(checkRoleCapabilities('orchestration', local)).toMatch(/does not support tool calling/);
    expect(checkRoleCapabilities('vision', local)).toMatch(/does not accept images/);
    const claude = createChatModel({ id: 'anthropic', type: 'anthropic' }, 'claude-opus-5-5');
    expect(checkRoleCapabilities('vision', claude)).toBeUndefined();
    expect(() => createChatModel({ id: 'juice', type: 'juice' }, 'juice-1')).toThrow(/design generator/);
    const noFallback = createChatModel({ id: 'anthropic', type: 'anthropic', refusalFallbacks: false }, 'claude-opus-5-5') as AnthropicChatModel;
    expect(noFallback.buildParams({ system: 's', messages: [] })).not.toHaveProperty('fallbacks');
  });
});

describe('verify (free credential checks)', () => {
  function jsonFetch(status: number, body: unknown): { fetch: typeof fetch; urls: string[]; methods: string[] } {
    const urls: string[] = [];
    const methods: string[] = [];
    const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      urls.push(String(input instanceof Request ? input.url : input));
      methods.push(init?.method ?? (input instanceof Request ? input.method : 'GET'));
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_v' } });
    };
    return { fetch: impl as typeof fetch, urls, methods };
  }

  it('Anthropic retrieves the model, and maps a 401 to auth_failed', async () => {
    const ok = jsonFetch(200, { id: 'claude-opus-5-5', type: 'model', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z' });
    const model = new AnthropicChatModel({ model: 'claude-opus-5-5', client: new Anthropic({ apiKey: 'sk-ant-test-0000000000000000', baseURL: 'http://anthropic.fixture', fetch: ok.fetch, maxRetries: 0 }) });
    await expect(model.verify()).resolves.toBe('Claude Opus 5.5 is available');
    expect(ok.urls[0]).toBe('http://anthropic.fixture/v1/models/claude-opus-5-5');
    expect(ok.methods[0]).toBe('GET');

    const denied = jsonFetch(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    const bad = new AnthropicChatModel({ model: 'claude-opus-5-5', client: new Anthropic({ apiKey: 'sk-ant-test-0000000000000000', baseURL: 'http://anthropic.fixture', fetch: denied.fetch, maxRetries: 0 }) });
    await expect(bad.verify()).rejects.toMatchObject({ code: 'auth_failed' });
  });

  it('OpenAI-compatible lists models and reports a model the endpoint does not list', async () => {
    const f = jsonFetch(200, { object: 'list', data: [{ id: 'gpt-x' }, { id: 'gpt-y' }] });
    const listed = new OpenAICompatibleChatModel({ providerId: 'openai', model: 'gpt-y', baseUrl: 'http://oai.fixture/v1/', apiKey: 'sk-test', fetchImpl: f.fetch });
    await expect(listed.verify()).resolves.toBe('gpt-y is listed');
    expect(f.urls[0]).toBe('http://oai.fixture/v1/models');
    const missing = new OpenAICompatibleChatModel({ providerId: 'openai', model: 'gpt-z', baseUrl: 'http://oai.fixture/v1', apiKey: 'sk-test', fetchImpl: f.fetch });
    await expect(missing.verify()).rejects.toMatchObject({ code: 'not_found' });
    const denied = jsonFetch(401, { error: { message: 'bad key' } });
    const bad = new OpenAICompatibleChatModel({ providerId: 'openai', model: 'gpt-y', baseUrl: 'http://oai.fixture/v1', apiKey: 'sk-test', fetchImpl: denied.fetch });
    await expect(bad.verify()).rejects.toMatchObject({ code: 'auth_failed' });
  });

  it('Gemini reads the model resource', async () => {
    const f = jsonFetch(200, { name: 'models/gemini-x', displayName: 'Gemini X' });
    const model = new GeminiChatModel({ providerId: 'gemini', model: 'gemini-x', baseUrl: 'http://gem.fixture/v1beta', apiKey: 'g-key', fetchImpl: f.fetch });
    await expect(model.verify()).resolves.toBe('Gemini X is available');
    expect(f.urls[0]).toBe('http://gem.fixture/v1beta/models/gemini-x');
  });
});
