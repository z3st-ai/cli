import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AgentRuntime, buildSystemPrompt, runPipelineInSession, type RunStatus } from '@zest/agent';
import { EXIT_CODES, ZestError, pathExists, textOf } from '@zest/core';
import { DEFAULT_CRITERIA, extractWorkspaceTokens, selectViewports, type AcceptanceResult } from '@zest/design';
import type { SessionRecord } from '@zest/sessions';
import { loadInstructions, toPosix } from '@zest/workspace';
import { exitCodeForRun, type CommandResult } from './output.js';
import { createReporter, type Reporter } from './reporter.js';
import { CONNECT_A_MODEL } from './roles.js';
import type { Run } from './runtime.js';

/** Where a run's events go: the interactive interface when it is attached, else progress lines on stderr. */
export function reporterFor(run: Run): Reporter {
  const front = run.frontEnd;
  if (front) {
    let lastErrorCode: string | undefined;
    return {
      emit(event) {
        if (event.type === 'error') lastErrorCode = event.error.code;
        front.emit(event);
      },
      get lastErrorCode() {
        return lastErrorCode;
      },
    };
  }
  const { io, globals, err } = run.base;
  return createReporter((line) => io.stderr.write(`${line}\n`), err, { quiet: Boolean(globals.quiet) });
}

/** The signal that cancels the current work: the interactive turn's, else the run's (Ctrl+C). */
export function activeSignal(run: Run): AbortSignal {
  return run.frontEnd?.signal ?? run.signal;
}

export function titleOf(prompt: string): string {
  const first = prompt.trim().split(/\r?\n/)[0] ?? '';
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}

/** A file name from the request: "Design a modern aviation dashboard" → "design-a-modern-aviation-dashboard". */
export function designSlug(prompt: string): string {
  const slug = prompt
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return slug || 'design';
}

function modelConfig(run: Run): Record<string, unknown> {
  const of = (role: string): string | null => run.roles.status.find((s) => s.role === role)?.resolved ?? null;
  return {
    design: of('design'),
    orchestration: of('orchestration'),
    vision: of('vision'),
    effort: run.base.config.effort,
    permissionMode: run.base.config.permissions.mode,
  };
}

/** The agent's system prompt for this workspace, and the key of what it depends on. */
async function systemPrompt(run: Run): Promise<{ text: string; key: string }> {
  const instructions = await loadInstructions(run.base.root);
  const tokens = await extractWorkspaceTokens(run.base.root, run.project.tokenSources, activeSignal(run));
  const designModel = run.engine.has('generate_design') && run.roles.design ? `${run.roles.design.provider}/${run.roles.design.model}` : undefined;
  const text = buildSystemPrompt({
    project: run.project,
    ...(instructions ? { instructions: instructions.text } : {}),
    tokens,
    viewports: run.viewports.map((v) => v.name),
    ...(designModel ? { designModel } : {}),
    browser: Boolean(run.renderer),
    platform: run.base.ctx.platform,
    shell: run.shell.displayName,
  });
  return { text, key: JSON.stringify({ tools: run.engine.names, designModel: designModel ?? null }) };
}

const CHANGING_TOOLS: Record<string, string> = { write_file: 'path', edit_file: 'path', generate_design: 'output' };

export interface AgentRunOptions {
  prompt: string;
  /** Continue this session instead of starting one. */
  session?: SessionRecord;
}

/** Agent mode: the orchestration model works through the tools until the request is done or a budget stops it. */
export async function runAgent(run: Run, options: AgentRunOptions): Promise<CommandResult> {
  const model = run.roles.orchestration;
  if (!model) {
    const s = run.roles.status.find((r) => r.role === 'orchestration');
    throw new ZestError('credentials_missing', s?.problem ?? 'Agent mode needs an orchestration model, and none is available.', {
      hint: s?.hint ?? CONNECT_A_MODEL,
    });
  }
  const { store } = run;
  if (!run.renderer && run.browserProblem) run.base.warn(`No browser: ${run.browserProblem}`);
  // External tools are part of the tool list, and so of the system prompt key.
  await run.connectMcp();
  const prompt = await systemPrompt(run);
  let session = options.session;
  let system = prompt.text;
  if (session) {
    // Reuse the stored prompt when nothing it depends on changed, so providers can keep their cache.
    const pc = session.projectContext ?? {};
    if (typeof pc.systemPrompt === 'string' && pc.systemPromptKey === prompt.key) system = pc.systemPrompt;
    else store.setProjectContext(session.id, { ...pc, project: run.project, systemPrompt: system, systemPromptKey: prompt.key });
  } else {
    session = store.createSession({
      mode: 'agent',
      title: titleOf(options.prompt),
      modelConfig: modelConfig(run),
      projectContext: { project: run.project, systemPrompt: system, systemPromptKey: prompt.key },
    });
  }
  const sessionId = session.id;
  store.acquire(sessionId);
  const reporter = reporterFor(run);
  const startedAt = Date.now();
  let status: RunStatus = 'failed';
  try {
    reporter.emit({ type: 'run_started', sessionId, mode: 'agent', model: `${model.provider}/${model.model}` });
    const agent = new AgentRuntime({ model, engine: run.engine, store, sessionId, system, budget: run.budget, emit: (e) => reporter.emit(e) });
    const result = await agent.run(options.prompt, activeSignal(run));
    status = result.status;
    const changed = new Set<string>();
    for (const call of store.listToolCalls(sessionId)) {
      const key = CHANGING_TOOLS[call.name];
      if (!key || call.status !== 'succeeded' || call.startedAt < startedAt) continue;
      const value = (call.input as Record<string, unknown> | null)?.[key];
      if (typeof value === 'string') changed.add(value);
    }
    const json = {
      mode: 'agent',
      sessionId,
      status: result.status,
      reason: result.reason,
      result: result.finalText,
      iterations: result.iterations,
      toolCalls: result.toolCalls,
      filesChanged: [...changed].sort(),
      usage: run.budget.usage,
      costUsd: run.budget.costUsd,
      costComplete: run.budget.costComplete,
    };
    const text = result.finalText || result.reason;
    return { exitCode: exitCodeForRun(result.status, reporter.lastErrorCode), json, text };
  } finally {
    store.release(sessionId, status === 'failed' ? 'failed' : 'idle');
  }
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/** Reference images from the command line: https URLs as given, local files as data URLs. */
export async function referenceImages(run: Run, values: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const v of values) {
    if (/^https:\/\//i.test(v) || /^data:image\//i.test(v)) {
      out.push(v);
      continue;
    }
    const file = path.resolve(run.base.cwd, v);
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (!type) throw new ZestError('usage', `${v} is not a PNG, JPEG, WebP or GIF image (or an https URL).`);
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new ZestError('not_found', `Could not read the image ${v}.`);
    }
    out.push(`data:${type};base64,${data.toString('base64')}`);
  }
  return out;
}

export interface PipelineRunOptions {
  requirement: string;
  /** Output HTML file, relative to cwd. Default: designs/<slug>.html (a new file). */
  output?: string;
  images?: string[];
  /** Explicit requirements, judged by the vision model. */
  requirements?: string[];
  viewports?: string[];
  assets?: 'remote' | 'local';
  seed?: number;
  referenceIds?: string[];
  /** Pages to build on, as HTML (generators that take pages rather than ids). */
  referenceHtml?: string[];
  session?: SessionRecord;
}

async function uniqueOutput(run: Run, slug: string): Promise<string> {
  for (let n = 1; ; n++) {
    const rel = `designs/${slug}${n === 1 ? '' : `-${n}`}.html`;
    if (!(await pathExists(path.join(run.base.root, rel)))) return rel;
  }
}

function acceptanceJson(a: AcceptanceResult | null): unknown {
  if (!a) return null;
  return {
    passed: a.passed,
    reasons: a.reasons,
    blocking: a.blocking.map((f) => ({ viewport: f.viewport, kind: f.kind, severity: f.severity, selector: f.selector, message: f.message })),
    critiqueBlocking: a.critiqueBlocking,
    unmetRequirements: a.unmetRequirements,
    unverifiedRequirements: a.unverifiedRequirements,
  };
}

/** Design pipeline mode (any design model): generate → render → evaluate → refine, within the budgets. */
export async function runPipeline(run: Run, options: PipelineRunOptions): Promise<CommandResult> {
  const generator = run.roles.design;
  if (!generator) {
    const s = run.roles.status.find((r) => r.role === 'design');
    throw new ZestError('credentials_missing', s?.problem ?? 'No design model is available.', {
      hint: s?.hint ?? `${CONNECT_A_MODEL} Or set models.design.`,
    });
  }
  const { store, base } = run;
  const rel = options.output ? toPosix(path.relative(base.root, path.resolve(base.cwd, options.output))) : await uniqueOutput(run, designSlug(options.requirement));
  if (!/\.html?$/i.test(rel)) throw new ZestError('usage', `--output must be an .html file (got ${options.output}).`);
  const target = await run.workspace.resolveInside(rel);
  // The user named this file (or accepted the default) on the command line: writing it needs no further approval.
  run.grant({ kind: 'write-path', path: target.real });
  if (options.assets === 'local') {
    run.grant({ kind: 'write-path', path: path.join(path.dirname(target.real), `${path.basename(target.real).replace(/\.html?$/i, '')}-assets`) });
  }
  const configured = run.viewports.map((v) => v.name);
  const viewports = options.viewports?.length ? options.viewports : DEFAULT_CRITERIA.viewports.filter((v) => configured.includes(v));
  selectViewports(run.viewports, viewports);
  if (!run.renderer && run.browserProblem) run.base.warn(`No browser, so the design will not be checked: ${run.browserProblem}`);

  const session =
    options.session ??
    store.createSession({ mode: 'pipeline', title: titleOf(options.requirement), modelConfig: modelConfig(run), projectContext: { project: run.project } });
  store.acquire(session.id);
  const reporter = reporterFor(run);
  let finalStatus: RunStatus = 'failed';
  try {
    reporter.emit({ type: 'run_started', sessionId: session.id, mode: 'pipeline', model: `${generator.provider}/${generator.model}` });
    const outcome = await runPipelineInSession({
      store,
      sessionId: session.id,
      emit: (e) => reporter.emit(e),
      pipeline: {
        requirement: options.requirement,
        output: target.relative,
        criteria: { viewports, requirements: options.requirements ?? [] },
        budgets: {
          maxDesignGenerations: base.config.budgets.maxDesignGenerations,
          maxRefinements: base.config.budgets.maxRefinements,
          maxDurationMs: base.config.budgets.maxDurationMs,
        },
        ...(options.images?.length ? { images: options.images } : {}),
        ...(options.referenceIds?.length ? { referenceIds: options.referenceIds } : {}),
        ...(options.referenceHtml?.length ? { referenceHtml: options.referenceHtml } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        assets: options.assets ?? 'remote',
      },
      services: {
        generator,
        workspace: run.workspace,
        permissions: run.permissions,
        backups: run.backups,
        ...(run.renderer
          ? { renderer: { browser: run.renderer.browser, previews: run.renderer.previews, screenshotDir: run.renderer.screenshotDir, viewports: run.viewports } }
          : {}),
        ...(run.roles.vision ? { critic: run.roles.vision } : {}),
      },
      signal: activeSignal(run),
    });
    finalStatus = outcome.status;
    const r = outcome.result;
    const json = {
      mode: 'pipeline',
      sessionId: session.id,
      status: outcome.status,
      reason: outcome.reason,
      ...(r
        ? {
            result: r.status,
            stopReason: r.stopReason,
            output: r.output,
            delivered: r.delivered,
            generationId: r.generationId,
            generations: r.generations,
            iterations: r.iterations.map((it) => ({
              number: it.number,
              generationId: it.generationId,
              title: it.title,
              screenshots: it.screenshots.map((s) => ({ viewport: s.viewport, path: toPosix(path.relative(base.root, s.path)) })),
              passed: it.acceptance?.passed ?? null,
              reasons: it.acceptance?.reasons ?? [],
            })),
            acceptance: acceptanceJson(r.acceptance),
            usage: { design: r.designUsage, critique: r.critiqueUsage },
          }
        : {}),
    };
    // A design that was delivered but did not meet the criteria is not a success for automation.
    const exitCode = outcome.status === 'budget_exhausted' && r && r.status === 'stopped' ? EXIT_CODES.acceptance : exitCodeForRun(outcome.status, reporter.lastErrorCode);
    return { exitCode, json, text: outcome.reason };
  } finally {
    store.release(session.id, finalStatus === 'failed' ? 'failed' : 'idle');
  }
}

/** The request that started a session (its first user message). */
export function firstRequest(run: Run, sessionId: string): string {
  const first = run.store.loadTranscript(sessionId).find((m) => m.role === 'user' && m.kind === 'message');
  return first ? textOf(first).trim() : '';
}

/** The last design a pipeline session delivered: its file and generation. */
export function lastDesign(run: Run, sessionId: string): { path: string; generationId: string | null } | undefined {
  const designs = run.store.listArtifacts(sessionId).filter((a) => a.kind === 'design' && a.path);
  const last = designs[designs.length - 1];
  if (!last?.path) return undefined;
  const g = last.metadata.generationId;
  return { path: last.path, generationId: typeof g === 'string' ? g : null };
}
