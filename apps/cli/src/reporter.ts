import type { RuntimeEvent } from '@zest/agent';
import { redactor, textOf, toolCallsOf, truncateMiddle as truncate, type Usage } from '@zest/core';

const truncateMiddle = (text: string, max: number): string => truncate(text, max).text;
import type { PipelineEvent } from '@zest/design';
import type { Style } from './style.js';

export function formatUsage(u: Usage, costUsd: number | null, costComplete = true): string {
  const parts: string[] = [];
  const tokens = (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (tokens > 0) parts.push(`${tokens.toLocaleString('en-US')} tokens`);
  if (costUsd !== null) parts.push(`$${costUsd.toFixed(costUsd < 1 ? 4 : 2)}${costComplete ? '' : '+ (some models have no pricing)'}`);
  return parts.join(' · ');
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** One line for a tool call's input: the field a person wants to see first. */
function inputSummary(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const key of ['path', 'target', 'command', 'pattern', 'output', 'prompt', 'url', 'selector', 'viewport', 'mode']) {
    const v = o[key];
    if (typeof v === 'string' && v) return truncateMiddle(v.replace(/\s+/g, ' '), 80);
  }
  return '';
}

const PHASE_LABEL: Record<string, string> = {
  understand: 'Understand',
  inspect: 'Inspect',
  plan: 'Plan',
  generate: 'Generate',
  render: 'Render',
  evaluate: 'Evaluate',
  refine: 'Refine',
  deliver: 'Deliver',
};

export interface Reporter {
  emit(event: RuntimeEvent): void;
  /** The code of the last error the run reported (for the exit code). */
  readonly lastErrorCode: string | undefined;
}

/**
 * Prints run progress to stderr as plain lines: phases, tool calls, design
 * progress, findings, warnings. Results go to stdout separately, so piping
 * stdout never mixes in progress.
 */
export function createReporter(write: (line: string) => void, style: Style, options: { quiet: boolean; verbose?: boolean }): Reporter {
  let lastErrorCode: string | undefined;
  let lastProgress = '';
  const g = style.glyph;
  const line = (text: string): void => {
    if (!options.quiet) write(redactor.redact(text));
  };

  const pipeline = (e: PipelineEvent): void => {
    switch (e.type) {
      case 'design_progress': {
        const p = e.progress;
        const label = p.detail || p.status;
        if (label !== lastProgress) line(style.dim(`    ${g.ellipsis} ${label}`));
        lastProgress = label;
        break;
      }
      case 'design_generated':
        line(`  ${style.green(g.check)} Generated ${e.generationId}${e.title ? ` "${e.title}"` : ''} in ${formatMs(e.durationMs)}`);
        break;
      case 'file_written':
        line(`  ${style.green(g.check)} Wrote ${e.path}${e.backup ? style.dim(' (backup kept)') : ''}`);
        break;
      case 'screenshot':
        line(`  ${style.green(g.check)} Screenshot ${e.viewport} ${e.width}×${e.height}`);
        break;
      case 'diagnostics': {
        const counts = Object.entries(e.report.counts);
        const errors = e.report.findings.filter((f) => f.severity === 'error').length;
        const text = counts.length === 0 ? 'no findings' : counts.map(([k, n]) => `${k} ×${n}`).join(', ');
        line(`  ${errors > 0 ? style.red(g.cross) : counts.length ? style.yellow(g.warn) : style.green(g.check)} ${e.report.viewport.name}: ${text}`);
        break;
      }
      case 'critique':
        line(`  ${g.bullet} Critique (${e.model}): ${e.critique.summary}`);
        break;
      case 'critique_skipped':
        line(style.dim(`  ${g.dot} ${e.reason}`));
        break;
      case 'acceptance':
        line(e.result.passed ? `  ${style.green(g.check)} Accepted` : `  ${style.yellow(g.warn)} Not accepted: ${e.result.reasons.join('; ')}`);
        break;
      case 'decision':
        line(style.dim(`  ${g.arrow} ${e.decision}: ${e.rationale}`));
        break;
      default:
        break;
    }
  };

  return {
    get lastErrorCode() {
      return lastErrorCode;
    },
    emit(event) {
      switch (event.type) {
        case 'run_started':
          line(`${style.bold('zest')} ${style.dim(`${event.mode} · ${event.model} · session ${event.sessionId}`)}`);
          break;
        case 'phase':
          line(style.cyan(`${g.arrow} ${PHASE_LABEL[event.phase] ?? event.phase}`));
          break;
        case 'assistant_message': {
          // Narration between tool calls goes to stderr; the final answer is the result (stdout).
          const text = textOf(event.message).trim();
          if (text && toolCallsOf(event.message).length > 0) line(style.dim(text.split('\n').map((l) => `  ${l}`).join('\n')));
          break;
        }
        case 'tool_started':
          line(`  ${g.collapsed} ${event.name}${inputSummary(event.input) ? ` ${style.dim(inputSummary(event.input))}` : ''}`);
          break;
        case 'tool_progress':
          if (options.verbose) line(style.dim(`    ${truncateMiddle(event.message.trim(), 160)}`));
          break;
        case 'tool_finished':
          if (event.status === 'succeeded') line(style.dim(`    ${g.check} ${event.summary || event.name} (${formatMs(event.durationMs)})`));
          else line(`    ${event.status === 'denied' ? style.yellow(g.warn) : style.red(g.cross)} ${event.name} ${event.status}: ${event.error?.message ?? event.summary}`);
          break;
        case 'retry':
          line(style.yellow(`  ${g.warn} ${event.reason}; retrying in ${formatMs(event.delayMs)} (attempt ${event.attempt})`));
          break;
        case 'compacted':
          line(style.dim(`  ${g.dot} Context compacted: ~${event.tokensBefore.toLocaleString('en-US')} → ~${event.tokensAfter.toLocaleString('en-US')} tokens`));
          break;
        case 'budget_exhausted':
          line(style.yellow(`${g.warn} The ${event.budget.replace('_', ' ')} budget is used up (${event.used}/${event.limit}).`));
          break;
        case 'pipeline':
          pipeline(event.event);
          break;
        case 'warning':
          write(style.yellow(`${g.warn} ${redactor.redact(event.message)}`));
          break;
        case 'error':
          lastErrorCode = event.error.code;
          write(style.red(`${g.cross} ${redactor.redact(event.error.message)}`) + (event.error.hint ? `\n  ${redactor.redact(event.error.hint)}` : ''));
          break;
        case 'run_finished': {
          const usage = formatUsage(event.usage, event.costUsd);
          line(style.dim(`${g.rule.repeat(2)} ${event.status.replace('_', ' ')}${usage ? ` · ${usage}` : ''}`));
          break;
        }
        default:
          break;
      }
    },
  };
}
