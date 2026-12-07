import { describe, expect, it } from 'vitest';
import type { Message } from '@zest/core';
import type { ChatModel, ChatRequest, ModelEvent, StopReason } from '@zest/providers';
import { critiqueDesign, extractJsonObject, formatCritique } from '@zest/vision';

const SHOT = { viewport: 'desktop', width: 10, height: 10, mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' };
const VALID = { summary: 'Fine.', findings: [{ severity: 'minor', area: 'spacing', viewport: 'desktop', location: 'footer', issue: 'Tight.', suggestion: 'Add 24px.' }], requirements: [] };

function model(answers: Array<{ text: string; stopReason?: StopReason }>, caps: Partial<ChatModel['capabilities']> = {}, requests: ChatRequest[] = []): ChatModel {
  let i = 0;
  return {
    provider: 'scripted',
    model: 'v1',
    capabilities: { streaming: true, toolCalling: false, imageInput: true, structuredOutput: false, reasoning: false, contextWindow: 10_000, maxOutputTokens: 1000, ...caps },
    async *stream(request: ChatRequest): AsyncIterable<ModelEvent> {
      requests.push(structuredClone(request));
      const a = answers[Math.min(i++, answers.length - 1)]!;
      const message: Message = { role: 'assistant', content: [{ type: 'text', text: a.text }] };
      yield { type: 'message_complete', message, stopReason: a.stopReason ?? 'end_turn', usage: { inputTokens: 10, outputTokens: 5 }, model: 'v1' };
    },
  };
}

describe('critiqueDesign', () => {
  it('extracts JSON from bare or fenced answers', () => {
    expect(extractJsonObject('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('prefix {"a":{"b":2}} suffix')).toEqual({ a: { b: 2 } });
    expect(() => extractJsonObject('no json')).toThrow();
  });

  it('returns a validated critique and sums usage over a repair round', async () => {
    const requests: ChatRequest[] = [];
    const m = model([{ text: '{"summary": "x"}' }, { text: JSON.stringify(VALID) }], {}, requests);
    const r = await critiqueDesign(m, { screenshots: [SHOT], requirements: [] });
    expect(r.critique).toEqual(VALID);
    expect(r.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
    // The schema is in the prompt for models without structured output, and the bad answer is sent back.
    expect(JSON.stringify(requests[0]!.messages[0])).toContain('JSON Schema of the answer');
    expect(requests[1]!.messages).toHaveLength(3);
    expect(formatCritique(r.critique)).toContain('[minor] spacing (desktop) at footer');
  });

  it('uses structured output when the model supports it', async () => {
    const requests: ChatRequest[] = [];
    await critiqueDesign(model([{ text: JSON.stringify(VALID) }], { structuredOutput: true }, requests), { screenshots: [SHOT], requirements: [] });
    expect(requests[0]!.responseFormat?.name).toBe('design_critique');
    expect(JSON.stringify(requests[0]!.messages[0])).not.toContain('JSON Schema of the answer');
  });

  it('refuses models without image input, gives up after two invalid answers, and reports refusals', async () => {
    await expect(critiqueDesign(model([{ text: '{}' }], { imageInput: false }), { screenshots: [SHOT], requirements: [] })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(critiqueDesign(model([{ text: 'nope' }]), { screenshots: [SHOT], requirements: [] })).rejects.toMatchObject({ code: 'provider_error' });
    await expect(critiqueDesign(model([{ text: '', stopReason: 'refusal' }]), { screenshots: [SHOT], requirements: [] })).rejects.toMatchObject({ code: 'content_refused' });
    await expect(critiqueDesign(model([{ text: '{}' }]), { screenshots: [], requirements: [] })).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
