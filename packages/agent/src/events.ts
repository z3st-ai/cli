import type { Message, Usage } from '@zest/core';
import type { PipelineEvent, PipelinePhase } from '@zest/design';
import type { PermissionPrompt, Prompter, UserAnswer } from '@zest/permissions';
import type { StopReason } from '@zest/providers';
import type { ToolStatus } from '@zest/tools';

/** The run lifecycle, shared by both modes. */
export type LifecyclePhase = PipelinePhase;

export type RunStatus = 'completed' | 'budget_exhausted' | 'cancelled' | 'failed' | 'refused';

export type BudgetName = 'iterations' | 'tool_calls' | 'design_generations' | 'duration' | 'tokens' | 'cost';

/**
 * Everything a front end needs, as one discriminated union.
 * The TUI, the non-interactive printer and the JSON printer all consume this;
 * none of them talks to providers.
 */
export type RuntimeEvent =
  | { type: 'run_started'; sessionId: string; mode: 'agent' | 'pipeline'; model: string }
  | { type: 'phase'; phase: LifecyclePhase }
  | { type: 'turn_started'; iteration: number }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_streaming'; callId: string; name: string }
  | { type: 'assistant_message'; message: Message; stopReason: StopReason; usage: Usage; model: string }
  | { type: 'tool_started'; callId: string; name: string; input: unknown }
  | { type: 'tool_progress'; callId: string; name: string; message: string }
  | {
      type: 'tool_finished';
      callId: string;
      name: string;
      status: ToolStatus;
      durationMs: number;
      /** The first line of what the model saw. */
      summary: string;
      /** The text the model saw (redacted), at most 4000 characters, for an expandable view. */
      output: string;
      error?: { code: string; message: string; hint?: string };
    }
  | { type: 'permission_request'; prompt: PermissionPrompt; respond: (answer: UserAnswer) => void }
  | { type: 'retry'; attempt: number; delayMs: number; reason: string }
  | { type: 'compacted'; epoch: number; tokensBefore: number; tokensAfter: number }
  | { type: 'usage'; total: Usage; costUsd: number | null }
  | { type: 'budget_exhausted'; budget: BudgetName; limit: number; used: number }
  | { type: 'pipeline'; event: PipelineEvent }
  | { type: 'warning'; message: string }
  | { type: 'error'; error: { code: string; message: string; hint?: string } }
  | { type: 'run_finished'; status: RunStatus; reason: string; usage: Usage; costUsd: number | null };

export type EventSink = (event: RuntimeEvent) => void;

/**
 * A permission prompter that turns each question into a `permission_request`
 * event; the front end answers through `respond`. Cancelling the run answers
 * "deny", so nothing waits forever.
 */
export function eventPrompter(emit: EventSink): Prompter {
  return (prompt, signal) =>
    new Promise<UserAnswer>((resolve) => {
      let done = false;
      const answer = (a: UserAnswer): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(a);
      };
      const onAbort = (): void => answer('deny');
      if (signal?.aborted) return answer('deny');
      signal?.addEventListener('abort', onAbort, { once: true });
      emit({ type: 'permission_request', prompt, respond: answer });
    });
}
