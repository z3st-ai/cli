import type { ChatModelCapabilities } from '../types.js';

/**
 * Known Claude models and the request features each accepts, from Anthropic's
 * model reference (as of 2026-11-03). Unknown model ids get conservative
 * settings: no thinking or effort parameters, no fallbacks.
 */
export interface AnthropicModelProfile {
  contextWindow: number;
  maxOutputTokens: number;
  /** Accepts `thinking: {type: "adaptive"}`. */
  adaptiveThinking: boolean;
  /** Accepted `output_config.effort` levels; empty when effort is not supported. */
  effortLevels: ReadonlyArray<'low' | 'medium' | 'high' | 'xhigh' | 'max'>;
  /** Accepts server-side refusal fallbacks (`fallbacks: "default"`). */
  serverFallbacks: boolean;
}

const ALL_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const M = 1_000_000;
const K128 = 128_000;

const current = (serverFallbacks: boolean): AnthropicModelProfile => ({
  contextWindow: M,
  maxOutputTokens: K128,
  adaptiveThinking: true,
  effortLevels: ALL_EFFORT,
  serverFallbacks,
});

export const ANTHROPIC_MODELS: Readonly<Record<string, AnthropicModelProfile>> = {
  'claude-fable-5-2': current(true),
  'claude-fable-5-1': current(true),
  'claude-fable-5': current(false),
  'claude-opus-5-5': current(true),
  'claude-opus-5': current(true),
  'claude-opus-4-8': current(false),
  'claude-opus-4-7': current(false),
  'claude-opus-4-6': { ...current(false), effortLevels: ['low', 'medium', 'high', 'max'] },
  'claude-sonnet-5-5': current(true),
  'claude-sonnet-5': current(false),
  'claude-sonnet-4-6': { ...current(false), effortLevels: ['low', 'medium', 'high', 'max'] },
  'claude-haiku-5-5': current(false),
  'claude-haiku-4-5': { contextWindow: 200_000, maxOutputTokens: 64_000, adaptiveThinking: false, effortLevels: [], serverFallbacks: false },
};

/** The default orchestration model. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';

const UNKNOWN: AnthropicModelProfile = {
  contextWindow: 200_000,
  maxOutputTokens: 32_000,
  adaptiveThinking: false,
  effortLevels: [],
  serverFallbacks: false,
};

export function anthropicProfile(model: string): AnthropicModelProfile {
  return ANTHROPIC_MODELS[model] ?? UNKNOWN;
}

export function anthropicCapabilities(profile: AnthropicModelProfile): ChatModelCapabilities {
  return {
    streaming: true,
    toolCalling: true,
    imageInput: true,
    structuredOutput: true,
    reasoning: profile.adaptiveThinking,
    contextWindow: profile.contextWindow,
    maxOutputTokens: profile.maxOutputTokens,
  };
}

/** Picks the closest supported effort level at or below the requested one. */
export function effortFor(profile: AnthropicModelProfile, requested: string): AnthropicModelProfile['effortLevels'][number] | undefined {
  if (profile.effortLevels.length === 0) return undefined;
  const order = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
  const index = order.indexOf(requested as (typeof order)[number]);
  for (let i = index === -1 ? 2 : index; i >= 0; i--) {
    const level = order[i] as (typeof order)[number];
    if (profile.effortLevels.includes(level)) return level;
  }
  return profile.effortLevels[0];
}
