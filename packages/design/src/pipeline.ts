import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ZestError, addUsage, deadline, newId, throwIfAborted, writeFileAtomic, type Usage } from '@zest/core';
import type { PermissionManager } from '@zest/permissions';
import type { DesignArtifact, DesignGenerator, DesignProgress, ChatModel } from '@zest/providers';
import type { BrowserManager, DiagnosticReport, NamedViewport, PreviewManager } from '@zest/renderer';
import { critiqueDesign, type Critique } from '@zest/vision';
import { inspectProject, loadInstructions, toPosix, type BackupStore, type ProjectInfo, type WorkspaceBoundary } from '@zest/workspace';
import { DEFAULT_CRITERIA, evaluateAcceptance, type AcceptanceCriteria, type AcceptanceResult } from './acceptance.js';
import { composeBrief, refinementBrief } from './brief.js';
import { captureViewports, diagnosticsText, selectViewports, type Capture } from './evaluate.js';
import { extractWorkspaceTokens, type TokenReport } from './tokens.js';

export const PIPELINE_PHASES = ['understand', 'inspect', 'plan', 'generate', 'render', 'evaluate', 'refine', 'deliver'] as const;
export type PipelinePhase = (typeof PIPELINE_PHASES)[number];

export type PipelineEvent =
  | { type: 'phase'; phase: PipelinePhase; iteration: number }
  | { type: 'design_progress'; iteration: number; progress: DesignProgress }
  | { type: 'design_generated'; iteration: number; generationId: string; title: string | null; htmlChars: number; assets: number; usage: Usage; warnings: string[]; durationMs: number }
  | { type: 'file_written'; iteration: number; path: string; bytes: number; backup: string | null }
  | { type: 'screenshot'; iteration: number; viewport: string; path: string; width: number; height: number }
  | { type: 'diagnostics'; iteration: number; report: DiagnosticReport }
  | { type: 'critique'; iteration: number; critique: Critique; model: string; usage: Usage }
  | { type: 'critique_skipped'; iteration: number; reason: string }
  | { type: 'acceptance'; iteration: number; result: AcceptanceResult }
  | { type: 'decision'; iteration: number; decision: string; rationale: string }
  | { type: 'warning'; iteration: number; message: string };

export type PipelineStopReason = 'accepted' | 'max_refinements' | 'max_design_generations' | 'max_duration' | 'no_renderer';

export interface PipelineIteration {
  number: number;
  generationId: string;
  title: string | null;
  screenshots: Array<{ viewport: string; path: string }>;
  acceptance: AcceptanceResult | null;
  critique: Critique | null;
}

export interface PipelineResult {
  /** `accepted`: the criteria hold. `stopped`: a budget ran out first. `unverified`: no browser, so nothing was checked. */
  status: 'accepted' | 'stopped' | 'unverified';
  stopReason: PipelineStopReason;
  /** The delivered file, relative to the workspace. */
  output: string;
  /** The iteration whose design was delivered (the one with the fewest blocking problems). */
  delivered: number;
  generationId: string;
  iterations: PipelineIteration[];
  acceptance: AcceptanceResult | null;
  generations: number;
  designUsage: Usage;
  critiqueUsage: Usage;
}

export interface PipelineBudgets {
  maxDesignGenerations: number;
  maxRefinements: number;
  maxDurationMs: number;
}

export interface PipelineOptions {
  requirement: string;
  /** HTML file to write, relative to the workspace root. */
  output: string;
  criteria?: Partial<AcceptanceCriteria>;
  budgets: PipelineBudgets;
  /** Reference images from the user (https or data URLs). */
  images?: string[];
  /** Earlier generations to build on, by id (generators with `maxReferences`). */
  referenceIds?: string[];
  /** Earlier pages to build on, as HTML (generators with `maxReferenceDocuments`, such as chat models). */
  referenceHtml?: string[];
  seed?: number;
  /** "remote" keeps the generator's hosted image URLs; "local" downloads them next to the page. */
  assets?: 'remote' | 'local';
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
}

export interface PipelineRenderer {
  browser: BrowserManager;
  previews: PreviewManager;
  /** This run's screenshot folder. */
  screenshotDir: string;
  viewports: readonly NamedViewport[];
}

export interface PipelineServices {
  generator: DesignGenerator;
  workspace: WorkspaceBoundary;
  permissions: PermissionManager;
  backups: BackupStore;
  /** Without a renderer the page is generated and written but not checked. */
  renderer?: PipelineRenderer;
  /** The vision role. Without one, only deterministic checks decide. */
  critic?: ChatModel;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const TOOL = 'design_pipeline';

interface Round {
  iteration: PipelineIteration;
  artifact: DesignArtifact;
  html: string;
  /** Blocking problems; lower is better. Infinity when not evaluated. */
  score: number;
}

/**
 * The design pipeline (any design generator): understand → inspect
 * → plan → generate → render → evaluate → refine → deliver, with explicit
 * budgets. Deterministic code owns the loop; the generator only generates.
 */
export async function runDesignPipeline(options: PipelineOptions, services: PipelineServices): Promise<PipelineResult> {
  const emit = (event: PipelineEvent): void => options.onEvent?.(event);
  const now = services.now ?? Date.now;
  const started = now();
  const criteria: AcceptanceCriteria = { ...DEFAULT_CRITERIA, ...options.criteria };
  const caps = services.generator.capabilities;
  const signal = options.signal;

  // Understand
  emit({ type: 'phase', phase: 'understand', iteration: 0 });
  const requirement = options.requirement.trim();
  if (!requirement) throw new ZestError('usage', 'Describe the design to generate.');
  if (options.budgets.maxDesignGenerations < 1) {
    throw new ZestError('budget_exceeded', 'The design generation budget is 0.', { hint: 'Raise budgets.maxDesignGenerations.' });
  }
  if (!/\.html?$/i.test(options.output)) throw new ZestError('usage', `The output must be an .html file, not ${options.output}.`);
  const target = await services.workspace.resolveInside(options.output);
  const userImages = (options.images ?? []).slice(0, caps.maxImages);
  const userRefs = (options.referenceIds ?? []).slice(0, caps.maxReferences);
  if (services.renderer) {
    for (const name of criteria.viewports) {
      if (!services.renderer.viewports.some((v) => v.name === name)) {
        throw new ZestError('config_invalid', `The acceptance viewport "${name}" is not configured.`, {
          hint: `Configured viewports: ${services.renderer.viewports.map((v) => v.name).join(', ')}.`,
        });
      }
    }
  }

  // Inspect
  emit({ type: 'phase', phase: 'inspect', iteration: 0 });
  const root = services.workspace.root;
  const project: ProjectInfo = await inspectProject(root);
  const tokens: TokenReport = await extractWorkspaceTokens(root, project.tokenSources, signal);
  const instructions = await loadInstructions(root);
  throwIfAborted(signal);

  // Plan
  emit({ type: 'phase', phase: 'plan', iteration: 0 });
  const brief = composeBrief({ requirement, project, tokens, ...(instructions ? { instructions: instructions.text } : {}), criteria, maxChars: caps.maxPromptChars });
  emit({
    type: 'decision',
    iteration: 0,
    decision: `Brief of ${brief.length} characters for ${services.generator.provider}/${services.generator.model}`,
    rationale: [
      tokens.tokens.length ? `${tokens.tokens.length} design tokens from ${tokens.sources.length} file(s)` : 'no design tokens found',
      instructions ? 'ZEST.md included' : 'no ZEST.md',
      `checked at ${criteria.viewports.join(', ')}`,
    ].join('; '),
  });

  // The write permission is asked once, before anything is paid for.
  const outputRel = target.relative;
  await services.permissions.require(
    { tool: TOOL, effect: 'write', summary: `Write the generated design to ${outputRel}${target.exists ? ' (replacing it; a backup is kept)' : ''}`, paths: [{ path: target.real, inside: true }] },
    signal,
  );

  const rounds: Round[] = [];
  let designUsage: Usage = {};
  let critiqueUsage: Usage = {};
  let generations = 0;
  let stopReason: PipelineStopReason | undefined;
  let nextBrief = brief;
  let nextImages = userImages;
  let nextRefs = userRefs;
  const maxDocs = caps.maxReferenceDocuments ?? 0;
  let nextDocs = (options.referenceHtml ?? []).slice(0, maxDocs);

  for (let iteration = 1; ; iteration++) {
    const remaining = options.budgets.maxDurationMs - (now() - started);
    if (remaining <= 0) {
      stopReason = 'max_duration';
      break;
    }

    // Generate
    emit({ type: 'phase', phase: iteration === 1 ? 'generate' : 'refine', iteration });
    await services.permissions.require({ tool: TOOL, effect: 'design', summary: `Generate a design with ${services.generator.provider}/${services.generator.model}` }, signal);
    const time = deadline(remaining, signal, 'The design run');
    let artifact: DesignArtifact;
    try {
      const artifacts = await services.generator.generate(
        {
          prompt: nextBrief,
          ...(nextImages.length ? { images: nextImages } : {}),
          ...(nextRefs.length ? { referenceIds: nextRefs } : {}),
          ...(nextDocs.length ? { referenceHtml: nextDocs } : {}),
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
        },
        { signal: time.signal, idempotencyKey: newId('zest'), onProgress: (progress) => emit({ type: 'design_progress', iteration, progress }) },
      );
      generations++;
      const first = artifacts[0];
      if (!first) throw new ZestError('provider_error', `${services.generator.provider} returned no design.`);
      artifact = first;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Out of time during a refinement: deliver the best earlier round.
      if (error instanceof ZestError && error.code === 'timeout' && rounds.length > 0) {
        stopReason = 'max_duration';
        break;
      }
      throw error;
    } finally {
      time.clear();
    }
    designUsage = addUsage(designUsage, artifact.usage);
    emit({
      type: 'design_generated',
      iteration,
      generationId: artifact.generationId,
      title: artifact.title,
      htmlChars: artifact.html.length,
      assets: artifact.assets.length,
      usage: artifact.usage,
      warnings: artifact.warnings,
      durationMs: artifact.durationMs,
    });
    for (const w of artifact.warnings) emit({ type: 'warning', iteration, message: `${services.generator.provider}: ${w}` });

    const html = options.assets === 'local' ? await localizeAssets(artifact, target.real, services, signal, iteration, emit) : artifact.html;
    await writeOutput(target.real, outputRel, html, services, iteration, emit);
    const record: PipelineIteration = { number: iteration, generationId: artifact.generationId, title: artifact.title, screenshots: [], acceptance: null, critique: null };

    if (!services.renderer) {
      emit({ type: 'warning', iteration, message: 'No browser is available, so the design was not rendered or checked.' });
      rounds.push({ iteration: record, artifact, html, score: Number.POSITIVE_INFINITY });
      stopReason = 'no_renderer';
      break;
    }

    // Render
    emit({ type: 'phase', phase: 'render', iteration });
    const captures = await render(target.real, iteration, criteria, services.renderer, emit);
    record.screenshots = captures.map((c) => ({ viewport: c.viewport, path: c.path }));

    // Evaluate
    emit({ type: 'phase', phase: 'evaluate', iteration });
    let critique: Critique | undefined;
    if (services.critic) {
      try {
        const result = await critiqueDesign(
          services.critic,
          {
            screenshots: captures.map((c) => ({ viewport: c.viewport, width: c.width, height: c.height, ...c.model })),
            requirements: criteria.requirements,
            brief: requirement,
            diagnostics: diagnosticsText(captures),
          },
          signal ? { signal } : {},
        );
        critique = result.critique;
        critiqueUsage = addUsage(critiqueUsage, result.usage);
        emit({ type: 'critique', iteration, critique, model: result.model, usage: result.usage });
      } catch (error) {
        if (signal?.aborted) throw error;
        emit({ type: 'critique_skipped', iteration, reason: `The visual critique failed: ${(error as Error).message}` });
      }
    } else {
      emit({ type: 'critique_skipped', iteration, reason: 'No vision model is configured; only the automated checks decide.' });
    }
    const acceptance = evaluateAcceptance(
      captures.map((c) => c.report),
      critique,
      criteria,
    );
    record.acceptance = acceptance;
    record.critique = critique ?? null;
    emit({ type: 'acceptance', iteration, result: acceptance });
    rounds.push({ iteration: record, artifact, html, score: acceptance.blocking.length + acceptance.critiqueBlocking.length + acceptance.unmetRequirements.length });

    if (acceptance.passed) {
      stopReason = 'accepted';
      break;
    }
    const refinementsDone = iteration - 1;
    if (refinementsDone >= options.budgets.maxRefinements) {
      stopReason = 'max_refinements';
      break;
    }
    if (generations >= options.budgets.maxDesignGenerations) {
      stopReason = 'max_design_generations';
      break;
    }
    if (options.budgets.maxDurationMs - (now() - started) <= 0) {
      stopReason = 'max_duration';
      break;
    }

    // Refine: the next brief names the problems; the page itself and its screenshots go along.
    emit({ type: 'decision', iteration, decision: `Refine (round ${iteration})`, rationale: acceptance.reasons.join('; ') });
    const suggestions = (critique?.findings ?? []).filter((f) => !acceptance.critiqueBlocking.includes(f) && f.severity !== 'suggestion').map((f) => `${f.location}: ${f.suggestion}`);
    nextBrief = refinementBrief({ originalBrief: brief, acceptance, suggestions, iteration, maxChars: caps.maxPromptChars });
    const failing = new Set(acceptance.blocking.map((f) => f.viewport));
    const shots = [...captures].sort((a, b) => Number(failing.has(b.viewport)) - Number(failing.has(a.viewport))).flatMap((c) => (c.dataUrl ? [c.dataUrl] : []));
    nextImages = [...userImages, ...shots].slice(0, caps.maxImages);
    nextRefs = [artifact.generationId, ...userRefs.filter((r) => r !== artifact.generationId)].slice(0, Math.max(1, caps.maxReferences));
    // Generators that take pages rather than ids get this round's page itself.
    nextDocs = maxDocs > 0 ? [html] : [];
  }

  // Deliver the round with the fewest blocking problems (the latest on a tie).
  emit({ type: 'phase', phase: 'deliver', iteration: rounds.length });
  let best = rounds[rounds.length - 1];
  for (const r of rounds) if (best && r.score < best.score) best = r;
  if (!best) throw new ZestError('internal', 'The pipeline finished without a design.');
  const last = rounds[rounds.length - 1]!;
  if (best !== last) {
    emit({
      type: 'decision',
      iteration: best.iteration.number,
      decision: `Deliver round ${best.iteration.number} instead of round ${last.iteration.number}`,
      rationale: `Round ${best.iteration.number} has ${best.score} blocking problem(s); the last round has ${last.score}.`,
    });
    await writeOutput(target.real, outputRel, best.html, services, best.iteration.number, emit);
  }
  const reason = stopReason ?? 'max_refinements';
  return {
    status: reason === 'accepted' ? 'accepted' : reason === 'no_renderer' ? 'unverified' : 'stopped',
    stopReason: reason,
    output: outputRel,
    delivered: best.iteration.number,
    generationId: best.artifact.generationId,
    iterations: rounds.map((r) => r.iteration),
    acceptance: best.iteration.acceptance,
    generations,
    designUsage,
    critiqueUsage,
  };
}

async function writeOutput(file: string, rel: string, html: string, services: PipelineServices, iteration: number, emit: (e: PipelineEvent) => void): Promise<void> {
  const backup = await services.backups.save(file);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, html);
  emit({ type: 'file_written', iteration, path: rel, bytes: Buffer.byteLength(html), backup: backup ? toPosix(path.relative(services.workspace.root, backup.copy)) : null });
}

async function render(file: string, iteration: number, criteria: AcceptanceCriteria, r: PipelineRenderer, emit: (e: PipelineEvent) => void): Promise<Capture[]> {
  // The output's own folder is the server root, so the page and its local assets resolve.
  const preview = await r.previews.startStatic(path.dirname(file));
  const url = new URL(encodeURIComponent(path.basename(file)), preview.url).href;
  const captures = await captureViewports(r.browser, url, selectViewports(r.viewports, criteria.viewports), { dir: r.screenshotDir, prefix: `design-${iteration}`, forGenerator: true });
  for (const c of captures) {
    emit({ type: 'screenshot', iteration, viewport: c.viewport, path: c.path, width: c.width, height: c.height });
    emit({ type: 'diagnostics', iteration, report: c.report });
  }
  return captures;
}

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg' };

/** Downloads the generator's hosted images next to the page and points the HTML at the local copies. */
async function localizeAssets(
  artifact: DesignArtifact,
  file: string,
  services: PipelineServices,
  signal: AbortSignal | undefined,
  iteration: number,
  emit: (e: PipelineEvent) => void,
): Promise<string> {
  if (artifact.assets.length === 0) return artifact.html;
  const dir = path.join(path.dirname(file), `${path.basename(file).replace(/\.html?$/i, '')}-assets`);
  const hosts = [...new Set(artifact.assets.map((a) => new URL(a.url).host))];
  for (const host of hosts) {
    await services.permissions.require({ tool: TOOL, effect: 'network', summary: `Download the design's images from ${host}`, url: `https://${host}/` }, signal);
  }
  const rel = toPosix(path.relative(services.workspace.root, dir));
  await services.permissions.require({ tool: TOOL, effect: 'write', summary: `Save ${artifact.assets.length} images in ${rel}/`, paths: [{ path: dir, inside: true }] }, signal);
  await mkdir(dir, { recursive: true });
  const fetchImpl = services.fetchImpl ?? fetch;
  let html = artifact.html;
  let n = 0;
  for (const asset of artifact.assets) {
    n++;
    try {
      const res = await fetchImpl(asset.url, { signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const type = (res.headers.get('content-type') ?? asset.contentType).split(';')[0]!.trim();
      if (!type.startsWith('image/')) throw new Error(`not an image (${type})`);
      const name = `${String(n).padStart(2, '0')}.${EXTENSIONS[type] ?? 'img'}`;
      await writeFileAtomic(path.join(dir, name), new Uint8Array(await res.arrayBuffer()));
      html = html.split(asset.url).join(`${path.basename(dir)}/${name}`);
    } catch (error) {
      if (signal?.aborted) throw error;
      emit({ type: 'warning', iteration, message: `Kept the hosted URL for an image that could not be downloaded (${(error as Error).message}): ${asset.url}` });
    }
  }
  return html;
}
