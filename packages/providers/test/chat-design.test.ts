import { describe, expect, it } from 'vitest';
import { textOf, type Message } from '@zest/core';
import {
  CHAT_DESIGN_SYSTEM,
  ChatDesignGenerator,
  createDesignGenerator,
  extractHtml,
  type ChatModel,
  type ChatModelCapabilities,
  type ChatRequest,
  type DesignProgress,
  type ModelEvent,
  type StopReason,
} from '@zest/providers';

const PAGE = '<!doctype html>\n<html lang="en"><head><title>Bakery</title></head><body><h1>Fresh bread</h1></body></html>';

/** A chat model that answers each request with the next scripted reply, streamed in small pieces. */
class ScriptedChat implements ChatModel {
  readonly provider = 'local';
  readonly model = 'scripted-1';
  readonly capabilities: ChatModelCapabilities;
  readonly requests: ChatRequest[] = [];
  readonly #replies: Array<{ text: string; stopReason?: StopReason }>;

  constructor(replies: Array<{ text: string; stopReason?: StopReason }>, caps: Partial<ChatModelCapabilities> = {}) {
    this.#replies = [...replies];
    this.capabilities = { streaming: true, toolCalling: true, imageInput: false, structuredOutput: false, reasoning: false, contextWindow: 128_000, maxOutputTokens: 16_000, ...caps };
  }

  async *stream(request: ChatRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const reply = this.#replies.shift() ?? { text: '' };
    for (let i = 0; i < reply.text.length; i += 1500) yield { type: 'text_delta', text: reply.text.slice(i, i + 1500) };
    const message: Message = { role: 'assistant', content: [{ type: 'text', text: reply.text }] };
    yield { type: 'message_complete', message, stopReason: reply.stopReason ?? 'end_turn', usage: { inputTokens: 1200, outputTokens: 900 }, model: this.model };
  }
}

const userText = (r: ChatRequest | undefined): string => (r ? textOf(r.messages[0]!) : '');

describe('extractHtml', () => {
  it('finds the document in a fenced block, a bare reply, or surrounding prose', () => {
    expect(extractHtml(`\`\`\`html\n${PAGE}\n\`\`\``)).toBe(PAGE);
    expect(extractHtml(PAGE)).toBe(PAGE);
    expect(extractHtml(`Here is the page:\n\n\`\`\`html\n${PAGE}\n\`\`\`\n\nEnjoy.`)).toBe(PAGE);
    // A CSS block before the page is skipped; the first fence that holds a page wins.
    expect(extractHtml(`\`\`\`css\n.a{}\n\`\`\`\n\`\`\`\n${PAGE}\n\`\`\``)).toBe(PAGE);
    // An unclosed fence (the model hit its limit) still yields what was written.
    expect(extractHtml('```html\n<!doctype html><html><body><p>cut')).toBe('<!doctype html><html><body><p>cut');
    expect(extractHtml('I cannot help with that.')).toBeUndefined();
    expect(extractHtml('```js\nconsole.log(1)\n```')).toBeUndefined();
  });
});

describe('ChatDesignGenerator', () => {
  it('turns a brief into an artifact with the output contract as system prompt, streamed progress and usage', async () => {
    const chat = new ScriptedChat([{ text: `\`\`\`html\n${PAGE}\n\`\`\`` }]);
    const generator = new ChatDesignGenerator(chat);
    expect(generator.capabilities).toMatchObject({ maxImages: 0, maxReferences: 4, maxReferenceDocuments: 1, seed: false, cancellation: true, streaming: true });
    expect(generator.capabilities.maxPromptChars).toBeGreaterThan(100_000);
    const progress: DesignProgress[] = [];
    const [artifact] = await generator.generate({ prompt: 'A landing page for a bakery' }, { onProgress: (p) => progress.push(p) });
    expect(artifact).toMatchObject({ provider: 'local', model: 'scripted-1', title: 'Bakery', html: PAGE, assets: [], seed: null, usage: { inputTokens: 1200, outputTokens: 900 }, warnings: [] });
    expect(artifact!.generationId).toMatch(/^gen_/);
    expect(chat.requests[0]).toMatchObject({ system: CHAT_DESIGN_SYSTEM, maxOutputTokens: 16_000 });
    expect(userText(chat.requests[0])).toBe('A landing page for a bakery');
    expect(progress[0]).toMatchObject({ status: 'pending' });
    expect(progress.at(-1)).toMatchObject({ status: 'completed', generationId: artifact!.generationId });
  });

  it('builds on earlier pages: its own by id, and pages passed as HTML', async () => {
    const chat = new ScriptedChat([{ text: PAGE }, { text: PAGE.replace('Fresh bread', 'Fresh bread daily') }, { text: PAGE }]);
    const generator = new ChatDesignGenerator(chat);
    const [first] = await generator.generate({ prompt: 'A bakery page' });
    await generator.generate({ prompt: 'Make the headline more specific', referenceIds: [first!.generationId] });
    expect(userText(chat.requests[1])).toContain('## The current page');
    expect(userText(chat.requests[1])).toContain('<h1>Fresh bread</h1>');
    // A page passed as HTML wins over the remembered one (the file may have been edited since).
    const [third] = await generator.generate({ prompt: 'Revise', referenceIds: [first!.generationId, 'gen_from_another_process'], referenceHtml: ['<!doctype html><html><body>edited</body></html>'] });
    expect(third!.warnings).toEqual([]);
    expect(userText(chat.requests[2])).toContain('<body>edited</body>');
    expect(userText(chat.requests[2])).not.toContain('Fresh bread');
    // An unknown id with no page to stand in for it is said, not silently ignored.
    const [fourth] = await new ChatDesignGenerator(new ScriptedChat([{ text: PAGE }])).generate({ prompt: 'Revise', referenceIds: ['gen_from_another_process'] });
    expect(fourth!.warnings.join(' ')).toContain('gen_from_another_process');
  });

  it('sends images only to models that accept them, and says what it could not do', async () => {
    const image = `data:image/png;base64,${'iVBORw0KGgo='}`;
    const blind = new ChatDesignGenerator(new ScriptedChat([{ text: PAGE }]));
    const [a] = await blind.generate({ prompt: 'p', images: [image], seed: 7 });
    expect(a!.warnings).toEqual([expect.stringContaining('has no generation seed'), expect.stringContaining('does not accept images')]);
    const chat = new ScriptedChat([{ text: PAGE }], { imageInput: true });
    const seeing = new ChatDesignGenerator(chat);
    expect(seeing.capabilities.maxImages).toBe(8);
    await seeing.generate({ prompt: 'p', images: [image, 'https://example.com/ref.png', 'file:///etc/passwd'] });
    const parts = chat.requests[0]!.messages[0]!.content;
    expect(parts.filter((p) => p.type === 'image')).toEqual([
      { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'image', source: { kind: 'url', url: 'https://example.com/ref.png' } },
    ]);
  });

  it('reports refusals, replies without a page, and pages cut off at the output limit', async () => {
    await expect(new ChatDesignGenerator(new ScriptedChat([{ text: 'No.', stopReason: 'refusal' }])).generate({ prompt: 'p' })).rejects.toMatchObject({ code: 'content_refused' });
    await expect(new ChatDesignGenerator(new ScriptedChat([{ text: 'Sure! What colors do you like?' }])).generate({ prompt: 'p' })).rejects.toMatchObject({ code: 'provider_error', message: expect.stringContaining('did not return an HTML document') });
    const [cut] = await new ChatDesignGenerator(new ScriptedChat([{ text: '```html\n<!doctype html><html><body><section>', stopReason: 'max_tokens' }])).generate({ prompt: 'p' });
    expect(cut!.warnings.join(' ')).toContain('may be incomplete');
  });

  it('makes variants as separate requests, each asked for its own direction', async () => {
    const chat = new ScriptedChat([{ text: PAGE }, { text: PAGE }]);
    const artifacts = await new ChatDesignGenerator(chat).generate({ prompt: 'p', variants: 2 });
    expect(artifacts).toHaveLength(2);
    expect(new Set(artifacts.map((x) => x.generationId)).size).toBe(2);
    expect(userText(chat.requests[1])).toContain('variant 2');
  });

  it('is what the registry builds for a chat provider in the design role', () => {
    const generator = createDesignGenerator({ id: 'local', type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', declarations: { m: { contextWindow: 32_000, maxOutputTokens: 8000 } } }, 'm');
    expect(generator).toBeInstanceOf(ChatDesignGenerator);
    expect(generator.capabilities.maxPromptChars).toBeGreaterThanOrEqual(8000);
  });
});
