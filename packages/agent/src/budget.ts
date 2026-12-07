import { ZestError, addUsage, type Usage } from '@zest/core';
import type { Pricing } from '@zest/config';
import type { BudgetName } from './events.js';

export interface BudgetLimits {
  maxIterations: number;
  maxToolCalls: number;
  maxDesignGenerations: number;
  maxDurationMs: number;
  /** Total tokens (input, output and cache) in one run. */
  maxTokens?: number;
  /** Enforced only from configured pricing (Zest ships no prices). */
  maxCostUsd?: number;
}

export interface BudgetPricing {
  /** The orchestration model. */
  chat?: Pricing;
  /** The design generator. */
  design?: Pricing;
}

export interface Exhausted {
  budget: BudgetName;
  limit: number;
  used: number;
}

function tokenCost(usage: Usage, p: Pricing): number {
  const per = (tokens: number | undefined, price: number | undefined): number => ((tokens ?? 0) * (price ?? 0)) / 1_000_000;
  return per(usage.inputTokens, p.inputPerMTok) + per(usage.outputTokens, p.outputPerMTok) + per(usage.cacheReadTokens, p.cacheReadPerMTok ?? p.inputPerMTok) + per(usage.cacheWriteTokens, p.cacheWritePerMTok ?? p.inputPerMTok);
}

/** Token prices (chat models, also in the design role) and job prices (design services) can both apply. */
const tokenPriced = (p: Pricing | undefined): boolean => p?.inputPerMTok !== undefined && p.outputPerMTok !== undefined;

const totalTokens = (u: Usage): number => (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);

/**
 * Counts one run against its limits. Cost is computed only from pricing the
 * user configured; when a model in use has none, the cost shown is a lower
 * bound and `costComplete` is false.
 */
export class BudgetTracker {
  readonly limits: BudgetLimits;
  readonly #pricing: BudgetPricing;
  readonly #now: () => number;
  readonly startedAt: number;
  iterations = 0;
  toolCalls = 0;
  designGenerations = 0;
  chatUsage: Usage = {};
  designUsage: Usage = {};

  constructor(limits: BudgetLimits, options: { pricing?: BudgetPricing; now?: () => number } = {}) {
    this.limits = limits;
    this.#pricing = options.pricing ?? {};
    this.#now = options.now ?? Date.now;
    this.startedAt = this.#now();
  }

  get elapsedMs(): number {
    return this.#now() - this.startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.limits.maxDurationMs - this.elapsedMs);
  }

  get usage(): Usage {
    return addUsage(this.chatUsage, this.designUsage);
  }

  /** Whether every model used so far has pricing. */
  get costComplete(): boolean {
    const chatPriced = tokenPriced(this.#pricing.chat);
    const designPriced = this.#pricing.design?.perGenerationUsd !== undefined || tokenPriced(this.#pricing.design);
    return (this.iterations === 0 || chatPriced) && (this.designGenerations === 0 || designPriced);
  }

  /** Cost in USD from configured pricing, or null when nothing in use is priced. */
  get costUsd(): number | null {
    const chat = this.#pricing.chat ? tokenCost(this.chatUsage, this.#pricing.chat) : undefined;
    const d = this.#pricing.design;
    const design =
      d && (d.perGenerationUsd !== undefined || d.inputPerMTok !== undefined)
        ? (d.perGenerationUsd ?? 0) * this.designGenerations + (d.inputPerMTok !== undefined ? tokenCost(this.designUsage, d) : 0)
        : undefined;
    if (chat === undefined && design === undefined) return null;
    return (chat ?? 0) + (design ?? 0);
  }

  /** Problems with the limits themselves, for start-up warnings. */
  warnings(): string[] {
    const out: string[] = [];
    if (this.limits.maxCostUsd !== undefined && !this.#pricing.chat?.inputPerMTok && !this.#pricing.design?.perGenerationUsd && !this.#pricing.design?.inputPerMTok) {
      out.push('budgets.maxCostUsd is set but no pricing is configured for the models in use, so it cannot be enforced; the token and generation budgets still apply.');
    }
    return out;
  }

  /**
   * The first budget that stops a new model turn, if any. The tool-call budget
   * is not one of them: when it is used up, the model still gets its turn to
   * answer from the results it has, and further calls are refused.
   */
  exhausted(): Exhausted | undefined {
    if (this.iterations >= this.limits.maxIterations) return { budget: 'iterations', limit: this.limits.maxIterations, used: this.iterations };
    if (this.elapsedMs >= this.limits.maxDurationMs) return { budget: 'duration', limit: this.limits.maxDurationMs, used: this.elapsedMs };
    const tokens = totalTokens(this.usage);
    if (this.limits.maxTokens !== undefined && tokens >= this.limits.maxTokens) return { budget: 'tokens', limit: this.limits.maxTokens, used: tokens };
    const cost = this.costUsd;
    if (this.limits.maxCostUsd !== undefined && cost !== null && cost >= this.limits.maxCostUsd) return { budget: 'cost', limit: this.limits.maxCostUsd, used: cost };
    return undefined;
  }

  startTurn(): void {
    this.iterations++;
  }

  recordTurn(usage: Usage): void {
    this.chatUsage = addUsage(this.chatUsage, usage);
  }

  /** How many more tool calls may run. */
  remainingToolCalls(): number {
    return Math.max(0, this.limits.maxToolCalls - this.toolCalls);
  }

  recordToolCalls(n: number): void {
    this.toolCalls += n;
  }

  takeDesignGeneration(): void {
    if (this.designGenerations >= this.limits.maxDesignGenerations) {
      throw new ZestError('budget_exceeded', `The run's design generation budget (${this.limits.maxDesignGenerations}) is used up.`, {
        hint: 'Improve the existing design by editing its files, or raise budgets.maxDesignGenerations.',
      });
    }
    this.designGenerations++;
  }

  recordDesignUsage(usage: Usage): void {
    this.designUsage = addUsage(this.designUsage, usage);
  }
}
