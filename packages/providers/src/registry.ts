import { ZestError } from '@zest/core';
import { AnthropicChatModel } from './anthropic/adapter.js';
import { ChatDesignGenerator } from './chat-design.js';
import { GeminiChatModel } from './gemini/adapter.js';
import { JuiceDesignGenerator } from './juice/generator.js';
import { JUICE_DEFAULT_BASE_URL } from './juice/schemas.js';
import { OpenAICompatibleChatModel } from './openai/adapter.js';
import type { ChatModel, ChatModelCapabilities, DesignGenerator } from './types.js';

export type ProviderKind = 'chat' | 'design';
export type ProviderTypeName = 'anthropic' | 'openai-compatible' | 'gemini' | 'juice';

/**
 * Everything an adapter needs, already resolved by the composition root:
 * credentials looked up, `env:` headers expanded. Structurally independent of
 * @zest/config.
 */
export interface ProviderSettings {
  id: string;
  type: ProviderTypeName;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Per-model capability declarations from configuration. */
  declarations?: Record<string, Partial<ChatModelCapabilities>>;
  userAgent?: string;
  /** Anthropic: reasoning effort. */
  effort?: string;
  /** Anthropic: server-side refusal fallbacks (default true where supported). */
  refusalFallbacks?: boolean;
  fetchImpl?: typeof fetch;
}

/** "design": the provider only generates designs (Juice-1). "chat": a chat model, which can also fill the design role. */
export function providerKind(type: ProviderTypeName): ProviderKind {
  return type === 'juice' ? 'design' : 'chat';
}

export function createChatModel(settings: ProviderSettings, model: string): ChatModel {
  const caps = settings.declarations?.[model];
  switch (settings.type) {
    case 'anthropic':
      return new AnthropicChatModel({
        model,
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
        ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
        ...(settings.headers ? { headers: settings.headers } : {}),
        ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
        ...(settings.effort ? { effort: settings.effort } : {}),
        ...(settings.refusalFallbacks !== undefined ? { refusalFallbacks: settings.refusalFallbacks } : {}),
        ...(caps ? { capabilityOverrides: caps } : {}),
      });
    case 'openai-compatible':
      if (!settings.baseUrl) throw new ZestError('config_invalid', `Provider "${settings.id}" needs a baseUrl.`);
      return new OpenAICompatibleChatModel({
        providerId: settings.id,
        model,
        baseUrl: settings.baseUrl,
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
        ...(settings.headers ? { headers: settings.headers } : {}),
        ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(settings.fetchImpl ? { fetchImpl: settings.fetchImpl } : {}),
      });
    case 'gemini':
      return new GeminiChatModel({
        providerId: settings.id,
        model,
        baseUrl: settings.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: settings.apiKey ?? '',
        ...(settings.headers ? { headers: settings.headers } : {}),
        ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(settings.fetchImpl ? { fetchImpl: settings.fetchImpl } : {}),
      });
    case 'juice':
      throw new ZestError('unsupported', `"${settings.id}/${model}" is a design generator (Juice-1), not a chat model.`, {
        hint: 'It can only fill the design role (models.design). For agent mode, choose a chat model: Anthropic, Gemini, OpenAI or any OpenAI-compatible server, local ones included.',
      });
  }
}

/** The design role: a chat model through ChatDesignGenerator, or a design service. */
export function createDesignGenerator(settings: ProviderSettings, model: string): DesignGenerator {
  if (settings.type !== 'juice') return new ChatDesignGenerator(createChatModel(settings, model));
  return new JuiceDesignGenerator({
    apiKey: settings.apiKey ?? '',
    baseUrl: settings.baseUrl ?? JUICE_DEFAULT_BASE_URL,
    model,
    ...(settings.userAgent ? { userAgent: settings.userAgent } : {}),
    ...(settings.timeoutMs ? { timeoutMs: settings.timeoutMs } : {}),
    ...(settings.fetchImpl ? { fetchImpl: settings.fetchImpl } : {}),
  });
}

/** Capability gates per role (roles are configured independently). */
export function checkRoleCapabilities(role: 'orchestration' | 'vision' | 'engineering', model: ChatModel): string | undefined {
  const c = model.capabilities;
  if ((role === 'orchestration' || role === 'engineering') && !c.toolCalling) {
    return `${model.provider}/${model.model} does not support tool calling, which the ${role} role requires.`;
  }
  if (role === 'vision' && !c.imageInput) {
    return `${model.provider}/${model.model} does not accept images, which the vision role requires.`;
  }
  return undefined;
}
