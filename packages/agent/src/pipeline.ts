import path from 'node:path';
import { toPosix } from '@zest/workspace';
import { toZestError, type Usage, addUsage } from '@zest/core';
import { runDesignPipeline, type PipelineEvent, type PipelineOptions, type PipelineResult, type PipelineServices } from '@zest/design';
import type { SessionStore } from '@zest/sessions';
import type { EventSink, RunStatus } from './events.js';

export interface PipelineRunOptions {
  store: SessionStore;
  sessionId: string;
  emit: EventSink;
  pipeline: Omit<PipelineOptions, 'onEvent' | 'signal'>;
  services: PipelineServices;
  signal: AbortSignal;
}

export interface PipelineRunResult {
  status: RunStatus;
  reason: string;
  result?: PipelineResult;
}

function describe(r: PipelineResult): string {
  const why: Record<PipelineResult['stopReason'], string> = {
    accepted: 'it meets the acceptance criteria',
    max_refinements: 'the refinement budget is used up',
    max_design_generations: 'the design generation budget is used up',
    max_duration: 'the time budget is used up',
    no_renderer: 'no browser was available, so it was not checked',
  };
  const lines = [`Delivered ${r.output} (round ${r.delivered} of ${r.iterations.length}, generation ${r.generationId}): ${why[r.stopReason]}.`];
  if (r.acceptance && !r.acceptance.passed) lines.push(`Remaining: ${r.acceptance.reasons.join('; ')}.`);
  if (r.acceptance?.unverifiedRequirements.length) lines.push(`Not verified: ${r.acceptance.unverifiedRequirements.join('; ')}.`);
  return lines.join('\n');
}

/**
 * Runs the design pipeline inside a session: the request and the outcome are
 * messages, and every artifact, evaluation, iteration and decision is
 * recorded, so a pipeline run can be inspected and resumed like an agent run.
 */
export async function runPipelineInSession(options: PipelineRunOptions): Promise<PipelineRunResult> {
  const { store, sessionId, emit, services } = options;
  const root = services.workspace.root;
  const rel = (p: string): string => (path.isAbsolute(p) ? toPosix(path.relative(root, p)) : p);
  store.appendMessage(sessionId, { role: 'user', content: [{ type: 'text', text: options.pipeline.requirement }] });
  let lastGeneration: string | undefined;
  let critiqueUsage: Usage = {};

  const onEvent = (event: PipelineEvent): void => {
    emit({ type: 'pipeline', event });
    switch (event.type) {
      case 'phase':
        emit({ type: 'phase', phase: event.phase });
        break;
      case 'design_generated':
        lastGeneration = event.generationId;
        store.addUsage(sessionId, event.usage);
        break;
      case 'file_written':
        store.addArtifact(sessionId, {
          kind: 'design',
          path: event.path,
          description: `Round ${event.iteration}`,
          metadata: { iteration: event.iteration, generationId: lastGeneration ?? null, bytes: event.bytes, backup: event.backup },
        });
        break;
      case 'screenshot':
        store.addArtifact(sessionId, { kind: 'screenshot', path: rel(event.path), metadata: { iteration: event.iteration, viewport: event.viewport, width: event.width, height: event.height } });
        break;
      case 'diagnostics':
        store.addEvaluation(sessionId, {
          iteration: event.iteration,
          source: 'diagnostics',
          target: event.report.url,
          viewport: event.report.viewport.name,
          passed: !event.report.findings.some((f) => f.severity === 'error'),
          findings: event.report.findings,
          summary: Object.entries(event.report.counts).map(([k, n]) => `${k} ×${n}`).join(', ') || 'no findings',
        });
        break;
      case 'critique':
        critiqueUsage = addUsage(critiqueUsage, event.usage);
        store.addUsage(sessionId, event.usage);
        store.addEvaluation(sessionId, {
          iteration: event.iteration,
          source: 'critique',
          target: options.pipeline.output,
          viewport: null,
          passed: null,
          findings: [...event.critique.findings, ...event.critique.requirements.map((r) => ({ requirement: r.requirement, verdict: r.verdict, evidence: r.evidence }))],
          summary: `${event.critique.summary} (model opinion: ${event.model})`,
        });
        break;
      case 'acceptance':
        store.addEvaluation(sessionId, {
          iteration: event.iteration,
          source: 'acceptance',
          target: options.pipeline.output,
          viewport: null,
          passed: event.result.passed,
          findings: [...event.result.blocking, ...event.result.critiqueBlocking],
          summary: event.result.passed ? 'accepted' : event.result.reasons.join('; '),
        });
        store.addIteration(sessionId, {
          number: event.iteration,
          phase: 'evaluate',
          summary: event.result.passed ? 'Accepted.' : `Not accepted: ${event.result.reasons.join('; ')}.`,
          data: { generationId: lastGeneration ?? null, unverified: event.result.unverifiedRequirements },
        });
        break;
      case 'decision':
        store.addDecision(sessionId, event.decision, event.rationale);
        break;
      case 'warning':
        emit({ type: 'warning', message: event.message });
        break;
      default:
        break;
    }
  };

  try {
    const result = await runDesignPipeline({ ...options.pipeline, onEvent, signal: options.signal }, services);
    const summary = describe(result);
    store.appendMessage(
      sessionId,
      { role: 'assistant', content: [{ type: 'text', text: summary }] },
      { model: `${services.generator.provider}/${services.generator.model}`, usage: addUsage(result.designUsage, critiqueUsage) },
    );
    const status: RunStatus = result.status === 'stopped' ? 'budget_exhausted' : 'completed';
    emit({ type: 'run_finished', status, reason: summary, usage: addUsage(result.designUsage, critiqueUsage), costUsd: null });
    return { status, reason: summary, result };
  } catch (error) {
    const z = toZestError(error);
    const status: RunStatus = options.signal.aborted || z.code === 'cancelled' ? 'cancelled' : 'failed';
    store.appendMessage(sessionId, { role: 'assistant', content: [{ type: 'text', text: `The design run ${status === 'cancelled' ? 'was cancelled' : `failed: ${z.message}`}` }] });
    if (status === 'failed') emit({ type: 'error', error: { code: z.code, message: z.message, ...(z.hint ? { hint: z.hint } : {}) } });
    emit({ type: 'run_finished', status, reason: z.message, usage: {}, costUsd: null });
    return { status, reason: z.message };
  }
}
