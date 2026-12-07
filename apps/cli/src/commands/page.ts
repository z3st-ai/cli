import path from 'node:path';
import { Option, type Command } from 'commander';
import { EXIT_CODES, ZestError, openUrl, sleep, toZestError } from '@zest/core';
import { DEFAULT_CRITERIA, TOKEN_CATEGORIES, captureViewports, evaluatePage, selectViewports, type DesignToken, type PageEvaluation } from '@zest/design';
import type { Finding } from '@zest/renderer';
import { toPosix } from '@zest/workspace';
import type { BaseContext } from '../context.js';
import { collect, collectList } from '../globals.js';
import type { App, Options, Positional } from '../main.js';
import type { CommandResult } from '../output.js';
import { formatUsage } from '../reporter.js';
import { openRun, requireRenderer, type Run } from '../runtime.js';
import { table } from '../style.js';
import { resolveTarget, type PreviewOutput, type ResolvedTarget, type TargetOptions } from '../target.js';

function targetOptions(cmd: Command): Command {
  return cmd
    .option('--dev', "render the project's dev server")
    .option('--static', 'serve the folder statically, even when the project has a dev server')
    .option('--command <cmd>', 'dev-server command (default: preview.command, else the dev script in package.json)');
}

function targetMode(opts: Options): TargetOptions {
  if (opts.dev && opts.static) throw new ZestError('usage', 'Choose either --dev or --static.');
  return { mode: opts.dev ? 'dev' : opts.static ? 'static' : 'auto', ...(opts.command ? { command: opts.command as string } : {}) };
}

/** Paths shown to the user are relative to where they ran the command. */
const shown = (base: BaseContext, p: string): string => toPosix(path.relative(base.cwd, p)) || '.';

function targetJson(t: ResolvedTarget): unknown {
  return { input: t.input, url: t.url, kind: t.kind, ...(t.preview ? { preview: { id: t.preview.id, kind: t.preview.kind, ...(t.preview.command ? { command: t.preview.command } : {}) } } : {}) };
}

function findingJson(f: Finding): unknown {
  return { kind: f.kind, severity: f.severity, selector: f.selector, message: f.message, rect: f.rect, details: f.details };
}

// ── critique ────────────────────────────────────────────────────────────────

function critiqueText(base: BaseContext, e: PageEvaluation, target: ResolvedTarget): string {
  const s = base.out;
  const g = s.glyph;
  const lines: string[] = [`${s.bold('Critique')} ${target.url}`];
  for (const c of e.captures) {
    const findings = c.report.findings;
    lines.push('', `${s.bold(c.viewport)} ${s.dim(`${c.width}×${c.height} · ${shown(base, c.path)}`)}`);
    if (findings.length === 0) lines.push(`  ${s.green(g.check)} no findings`);
    for (const f of findings) {
      const mark = f.severity === 'error' ? s.red(g.cross) : f.severity === 'warning' ? s.yellow(g.warn) : s.dim(g.dot);
      lines.push(`  ${mark} ${f.kind}${f.selector ? s.dim(` ${f.selector}`) : ''}: ${f.message}`);
    }
  }
  if (e.critique) {
    lines.push('', `${s.bold('Visual critique')} ${s.dim(`(${e.critiqueModel}; a model's opinion, not a measurement)`)}`, `  ${e.critique.summary}`);
    for (const f of e.critique.findings) {
      lines.push(`  ${f.severity === 'major' ? s.red(g.cross) : f.severity === 'minor' ? s.yellow(g.warn) : s.dim(g.dot)} [${f.area}] ${f.location}: ${f.issue}`, s.dim(`      ${g.arrow} ${f.suggestion}`));
    }
    for (const r of e.critique.requirements) lines.push(`  ${r.verdict === 'met' ? s.green(g.check) : r.verdict === 'not_met' ? s.red(g.cross) : s.yellow('?')} ${r.requirement}: ${r.evidence}`);
  } else if (e.critiqueSkipped) {
    lines.push('', s.dim(e.critiqueSkipped));
  }
  const a = e.acceptance;
  lines.push('', a.passed ? s.green(`${g.check} Passes the acceptance criteria.`) : s.red(`${g.cross} Does not pass: ${a.reasons.join('; ')}.`));
  if (a.unverifiedRequirements.length) lines.push(s.yellow(`${g.warn} Not verified: ${a.unverifiedRequirements.join('; ')}.`));
  return lines.join('\n');
}

/** `zest critique` on a run that is already open (the interactive interface keeps one). */
export async function critiqueIn(run: Run, input: string | undefined, opts: Options, signal: AbortSignal = run.signal): Promise<CommandResult> {
  const base = run.base;
  {
    const r = requireRenderer(run);
    const viewports = (opts.viewport as string[] | undefined) ?? DEFAULT_CRITERIA.viewports.filter((v) => run.viewports.some((p) => p.name === v));
    selectViewports(run.viewports, viewports);
    const target = await resolveTarget(run, input, targetMode(opts));
    const failOn = (opts.failOn as 'error' | 'warning' | 'none' | undefined) ?? 'error';
    const critic = opts.critique === false ? undefined : run.roles.vision;
    if (opts.critique !== false && !critic) base.info(base.err.dim('No vision model is configured: only the automated checks run.'));
    base.info(base.err.dim(`Rendering ${target.url} at ${viewports.join(', ')}…`));
    const evaluation = await evaluatePage({
      url: target.url,
      browser: r.browser,
      viewports: run.viewports,
      criteria: {
        ...DEFAULT_CRITERIA,
        viewports,
        blockOn: failOn,
        ignore: (opts.ignore as string[] | undefined) ?? [],
        requirements: (opts.requirement as string[] | undefined) ?? [],
        critiqueBlockOn: (opts.failOnCritique as 'major' | 'minor' | 'none' | undefined) ?? 'none',
      },
      screenshotDir: r.screenshotDir,
      prefix: `critique-${++captureCount}`,
      ...(opts.brief ? { brief: opts.brief as string } : {}),
      ...(critic ? { critic } : {}),
      signal,
    });
    const a = evaluation.acceptance;
    const json = {
      target: targetJson(target),
      passed: a.passed,
      viewports: evaluation.captures.map((c) => ({
        name: c.viewport,
        width: c.width,
        height: c.height,
        screenshot: toPosix(path.relative(base.root, c.path)),
        counts: c.report.counts,
        findings: c.report.findings.map(findingJson),
      })),
      critique: evaluation.critique,
      critiqueModel: evaluation.critiqueModel,
      critiqueSkipped: evaluation.critiqueSkipped,
      acceptance: {
        passed: a.passed,
        failOn,
        reasons: a.reasons,
        blocking: a.blocking.map((f) => ({ viewport: f.viewport, kind: f.kind, severity: f.severity, selector: f.selector, message: f.message })),
        critiqueBlocking: a.critiqueBlocking,
        unmetRequirements: a.unmetRequirements,
        unverifiedRequirements: a.unverifiedRequirements,
      },
      usage: evaluation.critiqueUsage,
    };
    const usage = formatUsage(evaluation.critiqueUsage, null);
    if (usage) base.info(base.err.dim(`Critique used ${usage}.`));
    return { exitCode: a.passed ? EXIT_CODES.success : EXIT_CODES.acceptance, json, text: critiqueText(base, evaluation, target) };
  }
}

/** Screenshot and critique files of one run get distinct names. */
let captureCount = 0;

async function critique(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const run = await openRun(base, { browser: true });
  try {
    return await critiqueIn(run, args[0] as string | undefined, opts);
  } finally {
    await run.dispose();
  }
}

// ── screenshot ──────────────────────────────────────────────────────────────

/** `zest screenshot` on an open run. */
export async function screenshotIn(run: Run, input: string | undefined, opts: Options, signal: AbortSignal = run.signal): Promise<CommandResult> {
  const base = run.base;
  {
    const r = requireRenderer(run);
    const names = (opts.viewport as string[] | undefined) ?? [run.viewports[0]?.name ?? 'desktop'];
    const vps = selectViewports(run.viewports, names);
    const target = await resolveTarget(run, input, targetMode(opts));
    const dir = opts.out ? path.resolve(base.cwd, opts.out as string) : r.screenshotDir;
    const prefix = opts.out ? 'screenshot' : `screenshot-${++captureCount}`;
    const captures = await captureViewports(r.browser, target.url, vps, { dir, prefix, fullPage: opts.fullPage !== false, signal });
    const json = {
      target: targetJson(target),
      screenshots: captures.map((c) => ({ viewport: c.viewport, path: toPosix(path.relative(base.root, c.path)), absolutePath: c.path, width: c.width, height: c.height, findings: c.report.findings.length })),
    };
    return { json, text: captures.map((c) => `${shown(base, c.path)}  ${base.out.dim(`${c.viewport} ${c.width}×${c.height}`)}`).join('\n') };
  }
}

async function screenshot(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const run = await openRun(base, { browser: true });
  try {
    return await screenshotIn(run, args[0] as string | undefined, opts);
  } finally {
    await run.dispose();
  }
}

// ── preview ─────────────────────────────────────────────────────────────────

/** Starts (or reuses) a preview of the project or of a path; returns it with the URL to open. */
export async function startPreviewIn(run: Run, input: string | undefined, opts: Options): Promise<{ started: PreviewOutput; url: string }> {
  const mode = targetMode(opts);
  const value = input?.trim();
  if (value && /^https?:\/\//i.test(value)) throw new ZestError('usage', 'zest preview serves the project; to open a URL, use your browser (or zest screenshot / zest critique).');
  if (value) {
    const resolved = await run.workspace.resolveInside(path.resolve(run.base.cwd, value));
    if (!resolved.exists) throw new ZestError('not_found', `${value} does not exist.`);
    const isFile = /\.html?$/i.test(resolved.real);
    const started = await run.tool<PreviewOutput>('start_preview', { mode: isFile ? 'static' : mode.mode, path: isFile ? '.' : resolved.relative, ...(mode.command ? { command: mode.command } : {}) });
    return { started, url: isFile ? new URL(resolved.relative.split('/').map(encodeURIComponent).join('/'), started.url).href : started.url };
  }
  const started = await run.tool<PreviewOutput>('start_preview', { mode: mode.mode, path: '.', ...(mode.command ? { command: mode.command } : {}) });
  return { started, url: started.url };
}

async function preview(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const run = await openRun(base, { browser: 'preview' });
  try {
    const r = requireRenderer(run);
    const { started, url } = await startPreviewIn(run, args[0] as string | undefined, opts);
    const info = { id: started.id, kind: started.kind, url, root: started.root, ...(started.command ? { command: started.command } : {}) };
    // The URL is the result, and it is needed now, not when the preview stops.
    if (base.globals.json) base.io.stdout.write(`${JSON.stringify(info)}\n`);
    else base.io.stdout.write(`${url}\n`);
    base.info(base.err.dim(`${started.kind === 'dev' ? `Dev server \`${started.command}\`` : `Static server for ${started.root}`} is running. Press Ctrl+C to stop it.`));
    if (opts.open) {
      try {
        await openUrl(url, base.ctx);
      } catch (error) {
        base.warn(`Could not open a browser: ${toZestError(error).message}`);
      }
    }
    while (!run.signal.aborted) {
      await sleep(500, run.signal).catch(() => undefined);
      if (started.kind === 'dev' && !r.previews.get(started.id)) {
        base.warn('The dev server exited.');
        return { exitCode: EXIT_CODES.failure };
      }
    }
    return { exitCode: EXIT_CODES.success };
  } finally {
    await run.dispose();
  }
}

// ── tokens ──────────────────────────────────────────────────────────────────

interface TokensOutput {
  tokens: DesignToken[];
  counts: Record<string, number>;
  sources: string[];
  skipped: Array<{ source: string; name: string; reason: string }>;
  savedTo?: string;
}

/** `zest tokens` on an open run. */
export async function tokensIn(run: Run, opts: Options): Promise<CommandResult> {
  const base = run.base;
  {
    if (opts.save) run.grant({ kind: 'write-path', path: (await run.workspace.resolveInside(run.layout.designTokens)).real });
    const out = await run.tool<TokensOutput>('inspect_design_tokens', { ...(opts.category ? { category: opts.category } : {}), save: Boolean(opts.save) });
    const s = base.out;
    const lines: string[] = [];
    if (out.tokens.length === 0) lines.push('No design tokens found.');
    const byCategory = new Map<string, DesignToken[]>();
    for (const t of out.tokens) byCategory.set(t.category, [...(byCategory.get(t.category) ?? []), t]);
    for (const [category, list] of byCategory) {
      lines.push(`${s.bold(category)} ${s.dim(`(${list.length})`)}`);
      lines.push(table(list.map((t) => [t.name, t.value, s.dim(`${t.scope} · ${t.source}`)]), '  '));
      lines.push('');
    }
    if (out.sources.length) lines.push(s.dim(`Sources: ${out.sources.join(', ')}`));
    for (const k of out.skipped) lines.push(s.yellow(`${s.glyph.warn} Not read: ${k.source} ${k.name} (${k.reason})`));
    if (out.savedTo) lines.push(`Saved to ${out.savedTo}.`);
    return { json: out, text: lines.join('\n').replace(/\n{3,}/g, '\n\n') };
  }
}

async function tokens(base: BaseContext, _args: Positional, opts: Options): Promise<CommandResult> {
  const run = await openRun(base, { browser: false });
  try {
    return await tokensIn(run, opts);
  } finally {
    await run.dispose();
  }
}

export function registerPageCommands(program: Command, app: App): void {
  targetOptions(
    program
      .command('critique')
      .description('render a page at each viewport, run the automated checks and (with a vision model) a visual critique')
      .argument('[path]', 'an HTML file, a folder, a source folder (renders the dev server) or a URL; default: the project')
      .option('--viewport <names>', 'viewports, e.g. desktop,mobile (default: desktop,mobile)', collectList)
      .option('-r, --requirement <text>', 'an explicit requirement to judge (repeatable)', collect)
      .option('--brief <text>', 'what the page is for, for the visual critique')
      .addOption(new Option('--fail-on <severity>', 'automated findings that fail the check (exit code 10)').choices(['error', 'warning', 'none']).default('error'))
      .addOption(new Option('--fail-on-critique <severity>', 'critique findings that fail the check').choices(['major', 'minor', 'none']).default('none'))
      .option('--ignore <kinds>', 'finding kinds that never fail, e.g. small-text', collectList)
      .option('--no-critique', 'skip the vision model'),
  ).action(app.action(critique));

  targetOptions(
    program
      .command('screenshot')
      .description('take screenshots of a page at one or more viewports')
      .argument('[target]', 'an HTML file, a folder, a source folder or a URL; default: the project')
      .option('--viewport <names>', 'viewports, e.g. desktop,mobile (default: the first configured)', collectList)
      .option('--no-full-page', 'capture only the viewport, not the whole page')
      .option('-o, --out <dir>', 'folder for the PNGs (default: .zest/screenshots/<run>)'),
  ).action(app.action(screenshot));

  targetOptions(
    program
      .command('preview')
      .description('serve the project (its dev server, or a static server) until Ctrl+C')
      .argument('[path]', 'a folder or HTML file; default: the project')
      .option('--open', 'open the preview in your browser'),
  ).action(app.action(preview));

  program
    .command('tokens')
    .description("list the project's design tokens (CSS variables, token JSON, Tailwind theme)")
    .addOption(new Option('--category <name>', 'only this category').choices(TOKEN_CATEGORIES))
    .option('--save', 'also write them to .zest/design-tokens.json')
    .action(app.action(tokens));
}
