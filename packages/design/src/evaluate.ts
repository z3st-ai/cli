import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ZestError, addUsage, throwIfAborted, type ImageMediaType, type Usage } from '@zest/core';
import type { ChatModel } from '@zest/providers';
import type { BrowserManager, DiagnosticReport, NamedViewport } from '@zest/renderer';
import { critiqueDesign, type Critique } from '@zest/vision';
import { evaluateAcceptance, type AcceptanceCriteria, type AcceptanceResult } from './acceptance.js';

/** Above this, an image is re-encoded as JPEG before it goes to a model (providers cap base64 images near 5 MB). */
const MODEL_IMAGE_BYTES = 3_500_000;

/** One page rendered at one viewport. */
export interface Capture {
  viewport: string;
  /** The PNG on disk. */
  path: string;
  width: number;
  height: number;
  /** The screenshot for a vision model (PNG, or JPEG when the PNG is too large). Base64. */
  model: { mediaType: ImageMediaType; data: string };
  /** JPEG data URL for a design generator's reference images, when requested. */
  dataUrl?: string;
  report: DiagnosticReport;
}

export interface CaptureOptions {
  /** Folder for the PNGs; created when missing. */
  dir: string;
  /** File names are `<prefix>-<viewport>.png`. */
  prefix: string;
  /** Also produce a JPEG data URL (at most 4000 px on the long edge) for a design generator. */
  forGenerator?: boolean;
  fullPage?: boolean;
  signal?: AbortSignal;
}

/**
 * Renders a URL at each viewport, each in a fresh browser context (clean
 * console log, no state carried over), and runs the deterministic checks.
 */
export async function captureViewports(browser: BrowserManager, url: string, viewports: readonly NamedViewport[], options: CaptureOptions): Promise<Capture[]> {
  await mkdir(options.dir, { recursive: true });
  const captures: Capture[] = [];
  for (const vp of viewports) {
    throwIfAborted(options.signal);
    const session = await browser.open(vp);
    await session.navigate(url);
    const shotPath = path.join(options.dir, `${options.prefix}-${vp.name}.png`);
    const shot = await session.screenshot({ file: shotPath, ...(options.fullPage === false ? { fullPage: false } : {}) });
    const model = shot.bytes > MODEL_IMAGE_BYTES ? await session.screenshot({ type: 'jpeg', quality: 70 }) : shot;
    const forGenerator = options.forGenerator ? await session.screenshot({ type: 'jpeg', quality: 80, maxEdgePx: 4000 }) : undefined;
    const report = await session.diagnostics();
    captures.push({
      viewport: vp.name,
      path: shotPath,
      width: shot.width,
      height: shot.height,
      model: { mediaType: model.mediaType, data: model.data.toString('base64') },
      ...(forGenerator ? { dataUrl: `data:image/jpeg;base64,${forGenerator.data.toString('base64')}` } : {}),
      report,
    });
  }
  return captures;
}

/** The deterministic findings as text, for a vision model (so it does not repeat or contradict them). */
export function diagnosticsText(captures: readonly Capture[], perViewport = 15): string {
  const lines: string[] = [];
  for (const c of captures) {
    if (c.report.findings.length === 0) lines.push(`${c.viewport}: no findings.`);
    for (const f of c.report.findings.slice(0, perViewport)) lines.push(`${c.viewport}: [${f.severity}] ${f.kind}${f.selector ? ` at ${f.selector}` : ''}: ${f.message}`);
  }
  return lines.join('\n');
}

/** Resolves viewport names against the configured presets. */
export function selectViewports(all: readonly NamedViewport[], names: readonly string[]): NamedViewport[] {
  return names.map((name) => {
    const vp = all.find((v) => v.name === name);
    if (!vp) throw new ZestError('usage', `There is no viewport "${name}". Known viewports: ${all.map((v) => v.name).join(', ')}.`);
    return vp;
  });
}

export interface PageEvaluationOptions {
  url: string;
  browser: BrowserManager;
  /** Every configured preset; `criteria.viewports` picks from them. */
  viewports: readonly NamedViewport[];
  criteria: AcceptanceCriteria;
  screenshotDir: string;
  prefix: string;
  /** What the page is for; given to the vision model. */
  brief?: string;
  /** The vision role. Without one, only the deterministic checks decide. */
  critic?: ChatModel;
  signal?: AbortSignal;
}

export interface PageEvaluation {
  url: string;
  captures: Capture[];
  critique: Critique | null;
  /** The vision model that wrote the critique. */
  critiqueModel: string | null;
  /** Why there is no critique, when there is none. */
  critiqueSkipped: string | null;
  critiqueUsage: Usage;
  acceptance: AcceptanceResult;
}

/**
 * Evaluates an existing page: renders it at each viewport, runs the
 * deterministic checks, asks the vision model (when configured) for a
 * critique, and applies the acceptance criteria. Used by `zest critique`.
 */
export async function evaluatePage(options: PageEvaluationOptions): Promise<PageEvaluation> {
  const vps = selectViewports(options.viewports, options.criteria.viewports);
  const captures = await captureViewports(options.browser, options.url, vps, {
    dir: options.screenshotDir,
    prefix: options.prefix,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let critique: Critique | null = null;
  let critiqueModel: string | null = null;
  let critiqueSkipped: string | null = null;
  let critiqueUsage: Usage = {};
  if (options.critic) {
    try {
      const result = await critiqueDesign(
        options.critic,
        {
          screenshots: captures.map((c) => ({ viewport: c.viewport, width: c.width, height: c.height, ...c.model })),
          requirements: options.criteria.requirements,
          ...(options.brief ? { brief: options.brief } : {}),
          diagnostics: diagnosticsText(captures),
        },
        options.signal ? { signal: options.signal } : {},
      );
      critique = result.critique;
      critiqueModel = result.model;
      critiqueUsage = addUsage(critiqueUsage, result.usage);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      critiqueSkipped = `The visual critique failed: ${(error as Error).message}`;
    }
  } else {
    critiqueSkipped = 'No vision model is configured; only the automated checks decide.';
  }
  const acceptance = evaluateAcceptance(
    captures.map((c) => c.report),
    critique ?? undefined,
    options.criteria,
  );
  return { url: options.url, captures, critique, critiqueModel, critiqueSkipped, critiqueUsage, acceptance };
}
