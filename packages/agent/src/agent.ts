import { ZestError, deadline, sleep, textOf, toZestError, toolCallsOf, type Message, type ToolCallPart, type ToolResultPart, type ToolSpec } from '@zest/core';
import { completeTurn, type ChatModel, type ModelEvent } from '@zest/providers';
import type { SessionStore } from '@zest/sessions';
import { toToolResultPart, type ToolEngine, type ToolExecution } from '@zest/tools';
import type { BudgetTracker, Exhausted } from './budget.js';
import { ContextManager, prepareMessages as prepareForModel } from './context.js';
import type { EventSink, LifecyclePhase, RunStatus } from './events.js';
import { phaseOfTool } from './prompt.js';
import { stripImageData } from './strip.js';

export interface AgentOptions {
  model: ChatModel;
  engine: ToolEngine;
  store: SessionStore;
  sessionId: string;
  /** Byte-stable for the whole session (prompt caching). */
  system: string;
  budget: BudgetTracker;
  emit: EventSink;
  maxOutputTokens?: number;
  /** Share of the usable context window that triggers compaction. Default 0.8. */
  compactThreshold?: number;
  /** Retries of a model turn that failed with a retryable error, after the provider's own retries. Default 2. */
  turnRetries?: number;
  /** Delay before such a retry. Default 2 s. */
  turnRetryDelayMs?: number;
}

export interface RunResult {
  status: RunStatus;
  reason: string;
  /** The last text the model wrote. */
  finalText: string;
  iterations: number;
  toolCalls: number;
}

/**
 * The orchestrator: streams the orchestration model, executes its tool calls
 * through the engine (read-only calls in parallel, others in order), records
 * everything in the session, and loops until the model answers without tool
 * calls, a budget runs out, the run is cancelled or an error stops it.
 */
export class AgentRuntime {
  readonly #o: AgentOptions;
  readonly #context: ContextManager;
  #phase: LifecyclePhase | undefined;
  #evaluated = false;

  constructor(options: AgentOptions) {
    this.#o = options;
    this.#context = new ContextManager({
      model: options.model,
      store: options.store,
      sessionId: options.sessionId,
      reserveOutputTokens: this.#maxOutput,
      ...(options.compactThreshold !== undefined ? { threshold: options.compactThreshold } : {}),
    });
  }

  get #maxOutput(): number {
    return Math.min(this.#o.maxOutputTokens ?? 32_000, this.#o.model.capabilities.maxOutputTokens);
  }

  #setPhase(phase: LifecyclePhase): void {
    if (phase === this.#phase) return;
    this.#phase = phase;
    this.#o.emit({ type: 'phase', phase });
  }

  /** Runs one user request to completion. The session must be acquired by the caller. */
  async run(prompt: string | Message, signal: AbortSignal): Promise<RunResult> {
    const { store, sessionId, budget, emit, model, engine } = this.#o;
    const message: Message = typeof prompt === 'string' ? { role: 'user', content: [{ type: 'text', text: prompt }] } : prompt;
    store.appendMessage(sessionId, message);
    this.#phase = undefined;
    this.#evaluated = false;
    this.#setPhase('understand');
    for (const w of budget.warnings()) emit({ type: 'warning', message: w });

    // The duration budget is a hard limit: it also stops a long tool call or generation.
    const time = deadline(budget.remainingMs, signal, 'The run');
    const runSignal = time.signal;
    const tools: ToolSpec[] = engine.specs();
    let finalText = '';
    let compactedThisTurn = false;

    const finish = (status: RunStatus, reason: string): RunResult => {
      time.clear();
      if (status === 'completed') this.#setPhase('deliver');
      emit({ type: 'run_finished', status, reason, usage: budget.usage, costUsd: budget.costUsd });
      return { status, reason, finalText, iterations: budget.iterations, toolCalls: budget.toolCalls };
    };
    const stopped = (): RunResult | undefined => {
      if (signal.aborted) return finish('cancelled', 'Cancelled.');
      if (runSignal.aborted) return this.#exhausted({ budget: 'duration', limit: budget.limits.maxDurationMs, used: budget.elapsedMs }, finish);
      return undefined;
    };

    try {
      for (;;) {
        const stop = stopped();
        if (stop) return stop;
        const over = budget.exhausted();
        if (over) return this.#exhausted(over, finish);
        store.heartbeat(sessionId);

        let context: Message[] = store.loadContext(sessionId);
        if (this.#context.needsCompaction(this.#o.system, context, tools)) {
          const c = await this.#context.compact(this.#o.system, context, tools, runSignal);
          budget.recordTurn(c.usage);
          store.addUsage(sessionId, c.usage);
          emit({ type: 'compacted', epoch: c.epoch, tokensBefore: c.tokensBefore, tokensAfter: c.tokensAfter });
          context = store.loadContext(sessionId);
        }

        budget.startTurn();
        emit({ type: 'turn_started', iteration: budget.iterations });
        const final = await this.#turn(context, tools, runSignal);
        if (final === 'cancelled') return stopped() ?? finish('cancelled', 'Cancelled.');
        if (final instanceof ZestError) {
          emit({ type: 'error', error: { code: final.code, message: final.message, ...(final.hint ? { hint: final.hint } : {}) } });
          return finish('failed', final.message);
        }

        store.appendMessage(sessionId, final.message, { model: final.model, usage: final.usage, stopReason: final.stopReason });
        store.addUsage(sessionId, final.usage);
        budget.recordTurn(final.usage);
        emit({ type: 'assistant_message', message: final.message, stopReason: final.stopReason, usage: final.usage, model: final.model });
        emit({ type: 'usage', total: budget.usage, costUsd: budget.costUsd });
        const text = textOf(final.message).trim();
        if (text) finalText = text;

        if (final.stopReason === 'refusal') {
          return finish('refused', final.refusal?.explanation ?? `${model.model} declined the request.`);
        }
        if (final.stopReason === 'context_exceeded') {
          if (compactedThisTurn) return finish('failed', 'The context is still too large after compaction.');
          compactedThisTurn = true;
          const c = await this.#context.compact(this.#o.system, store.loadContext(sessionId), tools, runSignal);
          emit({ type: 'compacted', epoch: c.epoch, tokensBefore: c.tokensBefore, tokensAfter: c.tokensAfter });
          continue;
        }
        compactedThisTurn = false;

        const calls = toolCallsOf(final.message);
        if (calls.length === 0) {
          if (final.stopReason === 'pause') continue;
          if (final.stopReason === 'max_tokens') emit({ type: 'warning', message: 'The answer was cut off at the output token limit.' });
          return finish('completed', final.stopReason === 'max_tokens' ? 'The answer reached the output limit.' : 'Done.');
        }

        const { results, skipped } = await this.#executeAll(calls, runSignal);
        store.appendMessage(sessionId, { role: 'user', content: results });
        if (skipped > 0) return this.#exhausted({ budget: 'tool_calls', limit: budget.limits.maxToolCalls, used: budget.toolCalls }, finish);
      }
    } catch (error) {
      const stop = stopped();
      if (stop) return stop;
      const z = toZestError(error);
      emit({ type: 'error', error: { code: z.code, message: z.message, ...(z.hint ? { hint: z.hint } : {}) } });
      return finish('failed', z.message);
    }
  }

  #exhausted(over: Exhausted, finish: (status: RunStatus, reason: string) => RunResult): RunResult {
    this.#o.emit({ type: 'budget_exhausted', ...over });
    const names: Record<Exhausted['budget'], string> = {
      iterations: 'model turns',
      tool_calls: 'tool calls',
      design_generations: 'design generations',
      duration: 'time',
      tokens: 'tokens',
      cost: 'cost',
    };
    return finish('budget_exhausted', `The run's ${names[over.budget]} budget is used up.`);
  }

  /** One model turn, retried on retryable failures. Partial output of a failed attempt is discarded. */
  async #turn(context: Message[], tools: ToolSpec[], signal: AbortSignal): Promise<Extract<ModelEvent, { type: 'message_complete' }> | ZestError | 'cancelled'> {
    const { model, emit } = this.#o;
    const retries = this.#o.turnRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      try {
        return await completeTurn(
          model,
          { system: this.#o.system, messages: prepareForModel(context, model), tools, maxOutputTokens: this.#maxOutput },
          signal,
          (event) => {
            if (event.type === 'text_delta') emit({ type: 'text_delta', text: event.text });
            else if (event.type === 'reasoning_delta') emit({ type: 'reasoning_delta', text: event.text });
            else if (event.type === 'tool_call_start') emit({ type: 'tool_call_streaming', callId: event.id, name: event.name });
            else if (event.type === 'retry') emit({ type: 'retry', attempt: event.attempt, delayMs: event.delayMs, reason: event.reason });
          },
        );
      } catch (error) {
        if (signal.aborted) return 'cancelled';
        const z = toZestError(error, 'provider_error');
        if (z.code === 'cancelled') return 'cancelled';
        if (!z.retryable || attempt >= retries) return z;
        const delayMs = this.#o.turnRetryDelayMs ?? 2000;
        emit({ type: 'retry', attempt: attempt + 1, delayMs, reason: z.message });
        try {
          await sleep(delayMs, signal);
        } catch {
          return 'cancelled';
        }
      }
    }
  }

  async #executeAll(calls: ToolCallPart[], signal: AbortSignal): Promise<{ results: ToolResultPart[]; skipped: number }> {
    const { budget, engine } = this.#o;
    const allowed = budget.remainingToolCalls();
    const run = calls.slice(0, allowed);
    const skipped = calls.slice(allowed);
    budget.recordToolCalls(run.length);
    const results = new Map<string, ToolResultPart>();

    // Consecutive read-only calls run together; anything else runs alone, in order.
    for (let i = 0; i < run.length; ) {
      if (engine.isReadOnly(run[i]!.name)) {
        let j = i;
        while (j < run.length && engine.isReadOnly(run[j]!.name)) j++;
        const batch = run.slice(i, j);
        const done = await Promise.all(batch.map((c) => this.#execute(c, signal)));
        for (const r of done) results.set(r.callId, r);
        i = j;
      } else {
        const r = await this.#execute(run[i]!, signal);
        results.set(r.callId, r);
        i++;
      }
    }
    for (const c of skipped) {
      results.set(c.id, {
        type: 'tool_result',
        callId: c.id,
        isError: true,
        content: [{ type: 'text', text: `Not run: the run's tool-call budget (${budget.limits.maxToolCalls}) is used up.` }],
      });
    }
    // Every call gets an answer, in the order the model made them.
    return { results: calls.map((c) => results.get(c.id)!), skipped: skipped.length };
  }

  async #execute(call: ToolCallPart, signal: AbortSignal): Promise<ToolResultPart> {
    const { store, sessionId, emit, engine } = this.#o;
    const phase = phaseOfTool(call.name);
    if (phase) {
      if (phase === 'evaluate') this.#evaluated = true;
      this.#setPhase(phase === 'generate' && this.#evaluated ? 'refine' : phase);
    }
    store.recordToolStart(sessionId, { callId: call.id, name: call.name, input: call.input });
    emit({ type: 'tool_started', callId: call.id, name: call.name, input: call.input });
    let execution: ToolExecution;
    try {
      execution = await engine.execute({ id: call.id, name: call.name, input: call.input }, signal, (message) =>
        emit({ type: 'tool_progress', callId: call.id, name: call.name, message }),
      );
    } catch (error) {
      // The engine reports failures as results; this is a bug or an unexpected throw.
      const z = toZestError(error);
      execution = {
        callId: call.id,
        name: call.name,
        status: 'failed',
        input: call.input,
        error: { code: z.code, message: z.message },
        permissions: [],
        modelContent: [{ type: 'text', text: `Error: ${z.message}` }],
        truncated: false,
        durationMs: 0,
      };
    }
    store.recordToolEnd(sessionId, call.id, {
      status: execution.status === 'succeeded' ? 'succeeded' : execution.status === 'denied' ? 'denied' : execution.status === 'cancelled' ? 'interrupted' : 'failed',
      ...(execution.output !== undefined ? { output: stripImageData(execution.output) } : {}),
      ...(execution.error ? { error: execution.error.message } : {}),
      permission: execution.permissions,
    });
    const first = execution.modelContent.find((c) => c.type === 'text');
    const text = execution.modelContent
      .map((c) => (c.type === 'text' ? c.text : `[image${c.label ? `: ${c.label}` : ''}]`))
      .join('\n');
    emit({
      type: 'tool_finished',
      callId: call.id,
      name: call.name,
      status: execution.status,
      durationMs: execution.durationMs,
      summary: first && first.type === 'text' ? first.text.split('\n')[0]!.slice(0, 200) : '',
      output: text.length > 4000 ? `${text.slice(0, 4000)}\n… (${text.length - 4000} more characters)` : text,
      ...(execution.error ? { error: execution.error } : {}),
    });
    return toToolResultPart(execution);
  }
}

