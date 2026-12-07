import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ZestError, type ImageMediaType, type Usage } from '@zest/core';
import { DEFAULT_CRITERIA, captureViewports, evaluatePage, selectViewports, type Capture } from '@zest/design';
import type { ChatModel } from '@zest/providers';
import { defineTool, type ModelContent, type RendererServices, type ToolCallContext } from '@zest/tools';
import { CritiqueSchema, formatCritique } from '@zest/vision';
import { toPosix } from '@zest/workspace';

/**
 * Stateless page tools for other agents (`zest mcp serve`): each call renders
 * a target in fresh browser contexts, so no browser state is shared between
 * calls or clients. The agent itself uses the finer-grained browser tools.
 */

type PageTarget = { kind: 'url'; url: string } | { kind: 'path'; real: string; relative: string; dir: boolean };

function renderer(ctx: ToolCallContext): RendererServices {
  if (!ctx.renderer) {
    throw new ZestError('browser_unavailable', 'No browser is available to this server.', { hint: 'Run `zest doctor` to check that a Chromium-based browser is installed.' });
  }
  return ctx.renderer;
}

const TargetInput = z
  .string()
  .min(1)
  .max(4000)
  .describe('An http(s) URL, or an HTML file or a folder with an index.html in the workspace (e.g. "designs/pricing.html" or "dist").');

async function prepareTarget(target: string, ctx: ToolCallContext): Promise<{ checks: Array<{ effect: 'read' | 'browser'; summary: string; url?: string; paths?: Array<{ path: string; inside: boolean }> }>; state: PageTarget }> {
  renderer(ctx);
  const t = target.trim();
  if (/^https?:\/\//i.test(t)) {
    return { checks: [{ effect: 'browser', summary: `Open ${t} in the browser`, url: t }], state: { kind: 'url', url: t } };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) throw new ZestError('invalid_request', `Only http and https URLs can be opened, not ${t}.`);
  const resolved = await ctx.workspace.resolveInside(t);
  if (!resolved.exists) throw new ZestError('not_found', `${t} does not exist in the workspace.`);
  const info = await stat(resolved.real);
  if (info.isDirectory()) {
    const index = await stat(path.join(resolved.real, 'index.html')).catch(() => undefined);
    if (!index?.isFile()) throw new ZestError('not_found', `${resolved.relative} has no index.html.`);
  } else if (!/\.html?$/i.test(resolved.real)) {
    throw new ZestError('invalid_request', `${resolved.relative} is not an HTML file.`);
  }
  return {
    checks: [
      { effect: 'read', summary: `Serve ${resolved.relative} on 127.0.0.1`, paths: [{ path: resolved.real, inside: true }] },
      { effect: 'browser', summary: `Open ${resolved.relative} in the browser`, url: 'http://127.0.0.1/' },
    ],
    state: { kind: 'path', real: resolved.real, relative: resolved.relative, dir: info.isDirectory() },
  };
}

async function targetUrl(target: PageTarget, ctx: ToolCallContext): Promise<string> {
  if (target.kind === 'url') return target.url;
  // Served from the workspace root, so the page's relative links (../styles.css) work.
  const info = await renderer(ctx).previews.startStatic(ctx.workspace.root);
  const rel = toPosix(path.relative(info.root, target.real));
  const urlPath = rel.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  return new URL(target.dir && urlPath ? `${urlPath}/` : urlPath, info.url).href;
}

function viewportsFor(r: RendererServices, names: readonly string[] | undefined): string[] {
  if (names && names.length > 0) {
    selectViewports(r.viewports, names);
    return [...names];
  }
  const defaults = DEFAULT_CRITERIA.viewports.filter((n) => r.viewports.some((v) => v.name === n));
  return defaults.length > 0 ? defaults : r.viewports.slice(0, 1).map((v) => v.name);
}

const FindingOut = z.object({ kind: z.string(), severity: z.enum(['error', 'warning', 'info']), selector: z.string().nullable(), message: z.string() });
const ImageOut = z.object({ mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), data: z.string() });
const ViewportOut = z.object({
  viewport: z.string(),
  screenshot: z.string(),
  width: z.number(),
  height: z.number(),
  findings: z.array(FindingOut),
  /** Findings per kind, including those beyond the listed ones. */
  counts: z.record(z.string(), z.number()),
  image: ImageOut,
});

function viewportOut(c: Capture, root: string): z.infer<typeof ViewportOut> {
  return {
    viewport: c.viewport,
    screenshot: toPosix(path.relative(root, c.path)),
    width: c.width,
    height: c.height,
    findings: c.report.findings.map((f) => ({ kind: f.kind, severity: f.severity, selector: f.selector, message: f.message })),
    counts: { ...c.report.counts },
    image: { mediaType: c.model.mediaType as ImageMediaType, data: c.model.data },
  };
}

function findingsText(vps: ReadonlyArray<z.infer<typeof ViewportOut>>): string[] {
  const lines: string[] = [];
  for (const v of vps) {
    lines.push(`${v.viewport} (${v.width}×${v.height}, ${v.screenshot}): ${v.findings.length === 0 ? 'no findings' : `${v.findings.length} finding${v.findings.length === 1 ? '' : 's'}`}`);
    for (const f of v.findings.slice(0, 20)) lines.push(`  - [${f.severity}] ${f.kind}${f.selector ? ` at ${f.selector}` : ''}: ${f.message}`);
  }
  return lines;
}

function images(vps: ReadonlyArray<z.infer<typeof ViewportOut>>): ModelContent {
  return vps.map((v) => ({ type: 'image' as const, source: { kind: 'base64' as const, mediaType: v.image.mediaType, data: v.image.data }, label: `${v.viewport} screenshot` }));
}

export interface PageToolOptions {
  /** The vision role, for `critique_page`. Without one, only the automated checks decide. */
  critic?: ChatModel;
  /** Reports the critic's usage (budget and cost tracking). */
  recordUsage?: (usage: Usage) => void;
}

/** `capture_page` and `critique_page`, for `zest mcp serve`. */
export function pageTools(options: PageToolOptions = {}) {
  let n = 0;

  const capturePage = defineTool({
    name: 'capture_page',
    description:
      'Render a page in a real browser (Chromium) at one or more viewport presets, save full-page PNG screenshots in the workspace, and return them together with the automated checks ' +
      '(horizontal overflow, clipped or overlapping text, broken images, contrast, missing alt text, unlabeled controls, small targets and text, console and page errors, failed requests).',
    readOnly: true,
    timeoutMs: 5 * 60_000,
    input: z.strictObject({
      target: TargetInput,
      viewports: z.array(z.string()).max(6).optional().describe('Viewport presets, e.g. ["desktop", "tablet", "mobile"]. Default: desktop and mobile.'),
      fullPage: z.boolean().default(true),
    }),
    output: z.object({ url: z.string(), viewports: z.array(ViewportOut) }),
    prepare: (input, ctx) => prepareTarget(input.target, ctx),
    async run(input, target, ctx) {
      const r = renderer(ctx);
      const url = await targetUrl(target, ctx);
      const vps = selectViewports(r.viewports, viewportsFor(r, input.viewports));
      const captures = await captureViewports(r.browser, url, vps, { dir: r.screenshotDir, prefix: `capture-${++n}`, fullPage: input.fullPage, signal: ctx.signal });
      return { url, viewports: captures.map((c) => viewportOut(c, ctx.workspace.root)) };
    },
    toModel: (o) => [{ type: 'text', text: [`Rendered ${o.url}.`, ...findingsText(o.viewports)].join('\n') }, ...images(o.viewports)],
  });

  const critiquePage = defineTool({
    name: 'critique_page',
    description:
      'Evaluate a page the way Zest accepts its own designs: render it at each viewport, run the automated checks, and, when Zest has a vision model configured, add a visual critique ' +
      '(hierarchy, typography, spacing, color, responsiveness, accessibility, and whether each stated requirement is met). ' +
      'Returns pass or fail with the reasons, the findings with selectors, the critique (a model opinion, labelled as such) and the screenshots. ' +
      'Use it to check a page after changing it.',
    readOnly: true,
    timeoutMs: 10 * 60_000,
    input: z.strictObject({
      target: TargetInput,
      viewports: z.array(z.string()).max(6).optional().describe('Viewport presets. Default: desktop and mobile.'),
      brief: z.string().max(8000).optional().describe('What the page is for (audience, purpose), for the visual critique.'),
      requirements: z.array(z.string().min(1).max(500)).max(20).optional().describe('Explicit requirements the critique judges as met, not met or unclear.'),
      failOn: z.enum(['error', 'warning', 'none']).default('error').describe('Automated findings at or above this severity fail the check.'),
      critiqueFailOn: z.enum(['major', 'minor', 'none']).default('none').describe('Critique findings at or above this severity fail the check.'),
      ignore: z.array(z.string()).max(20).optional().describe('Finding kinds that never fail the check, e.g. ["small-text"].'),
      critique: z.boolean().default(true).describe('Ask the vision model, when one is configured.'),
    }),
    output: z.object({
      url: z.string(),
      passed: z.boolean(),
      reasons: z.array(z.string()),
      viewports: z.array(ViewportOut),
      critique: CritiqueSchema.nullable(),
      critiqueModel: z.string().nullable(),
      critiqueSkipped: z.string().nullable(),
      unmetRequirements: z.array(z.string()),
      unverifiedRequirements: z.array(z.string()),
    }),
    prepare: (input, ctx) => prepareTarget(input.target, ctx),
    async run(input, target, ctx) {
      const r = renderer(ctx);
      const url = await targetUrl(target, ctx);
      const critic = input.critique ? options.critic : undefined;
      const e = await evaluatePage({
        url,
        browser: r.browser,
        viewports: r.viewports,
        criteria: {
          viewports: viewportsFor(r, input.viewports),
          blockOn: input.failOn,
          ignore: input.ignore ?? [],
          requirements: input.requirements ?? [],
          critiqueBlockOn: input.critiqueFailOn,
        },
        screenshotDir: r.screenshotDir,
        prefix: `critique-${++n}`,
        ...(input.brief ? { brief: input.brief } : {}),
        ...(critic ? { critic } : {}),
        signal: ctx.signal,
      });
      options.recordUsage?.(e.critiqueUsage);
      return {
        url,
        passed: e.acceptance.passed,
        reasons: e.acceptance.reasons,
        viewports: e.captures.map((c) => viewportOut(c, ctx.workspace.root)),
        critique: e.critique,
        critiqueModel: e.critiqueModel,
        critiqueSkipped: e.critique ? null : input.critique ? e.critiqueSkipped : 'Not requested.',
        unmetRequirements: e.acceptance.unmetRequirements,
        unverifiedRequirements: e.acceptance.unverifiedRequirements,
      };
    },
    toModel(o) {
      const lines = [
        o.passed ? `PASS: ${o.url} meets the acceptance criteria.` : `FAIL: ${o.url}: ${o.reasons.join('; ')}.`,
        '',
        'Automated checks (measured):',
        ...findingsText(o.viewports),
        '',
        o.critique ? `Visual critique by ${o.critiqueModel} (a model's opinion, not a measurement):\n${formatCritique(o.critique)}` : `No visual critique: ${o.critiqueSkipped ?? 'not available'}`,
        ...(o.unverifiedRequirements.length ? ['', `Requirements nothing could verify: ${o.unverifiedRequirements.join('; ')}`] : []),
      ];
      return [{ type: 'text', text: lines.join('\n') }, ...images(o.viewports)];
    },
  });

  return [capturePage, critiquePage];
}
