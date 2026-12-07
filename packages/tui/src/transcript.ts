import type { RuntimeEvent } from '@zest/agent';
import { textOf, type Usage } from '@zest/core';
import type { StartupInfo } from './controller.js';

type PipelineEvent = Extract<RuntimeEvent, { type: 'pipeline' }>['event'];

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error';

export interface ToolEntry {
  callId: string;
  name: string;
  /** The input field a person wants to see first (path, target, command…). */
  detail: string;
  status: 'running' | 'succeeded' | 'failed' | 'denied' | 'invalid' | 'cancelled';
  durationMs?: number;
  /** Latest progress line while running. */
  progress?: string;
  /** What the model saw (bounded), for the expanded view. */
  output?: string;
  error?: { code: string; message: string; hint?: string };
  startedAt: number;
}

export type Item =
  | { id: number; kind: 'banner'; info: StartupInfo }
  | { id: number; kind: 'user'; text: string }
  | { id: number; kind: 'assistant'; text: string }
  | { id: number; kind: 'tool'; tool: ToolEntry; expanded: boolean }
  | { id: number; kind: 'notice'; level: NoticeLevel; text: string; hint?: string }
  | { id: number; kind: 'block'; text: string; markdown: boolean }
  | { id: number; kind: 'step'; level: NoticeLevel | 'muted'; text: string }
  | { id: number; kind: 'summary'; text: string };

/** The request in progress: what is not final yet. */
export interface Live {
  startedAt: number;
  /** Assistant text streamed since the last complete message. */
  streaming: string;
  /** The model's reasoning summary streamed in this turn (shown live, dimmed, when ui.showReasoning). */
  reasoning?: string;
  tools: ToolEntry[];
  phase?: string;
  /** The design generator's latest progress line. */
  progress?: string;
  mode?: 'agent' | 'pipeline';
}

export const PHASE_LABEL: Record<string, string> = {
  understand: 'Understanding',
  inspect: 'Inspecting',
  plan: 'Planning',
  generate: 'Generating',
  render: 'Rendering',
  evaluate: 'Evaluating',
  refine: 'Refining',
  deliver: 'Delivering',
};

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function totalTokens(u: Usage): number {
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
}

export function formatTokens(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : n.toLocaleString('en-US');
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
}

/** One line for a tool call's input. */
export function toolDetail(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const key of ['path', 'target', 'command', 'pattern', 'output', 'url', 'selector', 'prompt', 'viewport', 'mode', 'text']) {
    const v = o[key];
    if (typeof v === 'string' && v.trim()) {
      const one = v.replace(/\s+/g, ' ').trim();
      return one.length > 72 ? `${one.slice(0, 71)}…` : one;
    }
  }
  return '';
}

/** A pipeline event as a transcript line, or undefined for events shown only live. */
function pipelineStep(e: PipelineEvent): { level: NoticeLevel | 'muted'; text: string } | undefined {
  switch (e.type) {
    case 'design_generated':
      return { level: 'success', text: `Generated ${e.generationId}${e.title ? ` "${e.title}"` : ''} in ${formatMs(e.durationMs)}` };
    case 'file_written':
      return { level: 'success', text: `Wrote ${e.path}${e.backup ? ' (backup kept)' : ''}` };
    case 'screenshot':
      return { level: 'muted', text: `Screenshot ${e.viewport} ${e.width}×${e.height}` };
    case 'diagnostics': {
      const counts = Object.entries(e.report.counts);
      const errors = e.report.findings.some((f) => f.severity === 'error');
      return {
        level: errors ? 'error' : counts.length ? 'warning' : 'success',
        text: `${e.report.viewport.name}: ${counts.length === 0 ? 'no findings' : counts.map(([k, n]) => `${k} ×${n}`).join(', ')}`,
      };
    }
    case 'critique':
      return { level: 'info', text: `Critique (${e.model}, an opinion): ${e.critique.summary}` };
    case 'critique_skipped':
      return { level: 'muted', text: e.reason };
    case 'acceptance':
      return e.result.passed ? { level: 'success', text: 'Accepted' } : { level: 'warning', text: `Not accepted: ${e.result.reasons.join('; ')}` };
    case 'decision':
      return { level: 'muted', text: `${e.decision}: ${e.rationale}` };
    case 'warning':
      return { level: 'warning', text: e.message };
    default:
      return undefined;
  }
}

/**
 * Turns runtime events into transcript items (final, printed once) and the
 * live state (redrawn while the request runs). Pure: no rendering, no I/O.
 */
export class TranscriptModel {
  items: Item[] = [];
  live: Live | undefined;
  usage: { tokens: number; costUsd: number | null } | undefined;
  #next = 1;

  add(item: DistributiveOmit<Item, 'id'>): Item {
    const full = { ...item, id: this.#next++ } as Item;
    this.items = [...this.items, full];
    return full;
  }

  begin(now = Date.now()): void {
    this.live = { startedAt: now, streaming: '', tools: [] };
  }

  /** Ends the request: whatever is still streaming is kept, running tools are marked cancelled. */
  end(): void {
    const live = this.live;
    if (!live) return;
    if (live.streaming.trim()) this.add({ kind: 'assistant', text: live.streaming });
    for (const t of live.tools) this.add({ kind: 'tool', tool: { ...t, status: 'cancelled' }, expanded: false });
    this.live = undefined;
  }

  apply(event: RuntimeEvent, now = Date.now()): void {
    const live = (this.live ??= { startedAt: now, streaming: '', tools: [] });
    switch (event.type) {
      case 'run_started':
        live.mode = event.mode;
        break;
      case 'phase':
        live.phase = event.phase;
        break;
      case 'text_delta':
        live.streaming += event.text;
        break;
      case 'reasoning_delta':
        // Bounded: only the end is ever shown.
        live.reasoning = `${live.reasoning ?? ''}${event.text}`.slice(-2000);
        break;
      case 'assistant_message': {
        const text = textOf(event.message).trim();
        if (text) this.add({ kind: 'assistant', text });
        live.streaming = '';
        live.reasoning = undefined;
        break;
      }
      case 'tool_started':
        live.tools = [...live.tools, { callId: event.callId, name: event.name, detail: toolDetail(event.input), status: 'running', startedAt: now }];
        break;
      case 'tool_progress':
        live.tools = live.tools.map((t) => (t.callId === event.callId ? { ...t, progress: event.message.trim().split('\n').pop()?.slice(0, 160) ?? '' } : t));
        break;
      case 'tool_finished': {
        const started = live.tools.find((t) => t.callId === event.callId);
        live.tools = live.tools.filter((t) => t.callId !== event.callId);
        this.add({
          kind: 'tool',
          expanded: false,
          tool: {
            callId: event.callId,
            name: event.name,
            detail: started?.detail ?? '',
            status: event.status,
            durationMs: event.durationMs,
            output: event.output,
            ...(event.error ? { error: event.error } : {}),
            startedAt: started?.startedAt ?? now,
          },
        });
        break;
      }
      case 'retry':
        this.add({ kind: 'step', level: 'warning', text: `${event.reason}; retrying in ${formatMs(event.delayMs)} (attempt ${event.attempt})` });
        break;
      case 'compacted':
        this.add({ kind: 'step', level: 'muted', text: `Context compacted: ~${formatTokens(event.tokensBefore)} → ~${formatTokens(event.tokensAfter)} tokens` });
        break;
      case 'usage':
        this.usage = { tokens: totalTokens(event.total), costUsd: event.costUsd };
        break;
      case 'budget_exhausted':
        this.add({ kind: 'notice', level: 'warning', text: `The ${event.budget.replace('_', ' ')} budget is used up (${event.used}/${event.limit}).` });
        break;
      case 'pipeline': {
        const e = event.event;
        if (e.type === 'phase') live.phase = e.phase;
        else if (e.type === 'design_progress') live.progress = e.progress.detail || e.progress.status;
        else {
          const step = pipelineStep(e);
          if (step) this.add({ kind: 'step', ...step });
        }
        break;
      }
      case 'warning':
        this.add({ kind: 'notice', level: 'warning', text: event.message });
        break;
      case 'error':
        this.add({ kind: 'notice', level: 'error', text: event.error.message, ...(event.error.hint ? { hint: event.error.hint } : {}) });
        break;
      case 'run_finished': {
        this.usage = { tokens: totalTokens(event.usage), costUsd: event.costUsd };
        const parts = [event.status === 'completed' ? 'Done' : event.status.replace('_', ' '), formatMs(now - live.startedAt)];
        const tokens = totalTokens(event.usage);
        if (tokens) parts.push(`${formatTokens(tokens)} tokens`);
        if (event.costUsd !== null && event.costUsd > 0) parts.push(formatCost(event.costUsd));
        if (event.status !== 'completed' && event.reason) parts.push(event.reason);
        this.add({ kind: 'summary', text: parts.join(' · ') });
        break;
      }
      default:
        break;
    }
  }

  /** The tool items of the most recent request, expanded (Ctrl+O). */
  expandLast(): Item[] {
    const lastUser = this.items.map((i) => i.kind).lastIndexOf('user');
    return this.items.slice(lastUser + 1).filter((i): i is Extract<Item, { kind: 'tool' }> => i.kind === 'tool' && Boolean(i.tool.output || i.tool.error));
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
