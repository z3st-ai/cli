import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { currentPlatformContext, textOf, type Message } from '@zest/core';
import { DEFAULT_CRITERIA, composeBrief, evaluateAcceptance, refinementBrief, runDesignPipeline, type PipelineEvent, type PipelineServices } from '@zest/design';
import { PermissionManager, type PermissionMode } from '@zest/permissions';
import { CHAT_DESIGN_SYSTEM, ChatDesignGenerator, JuiceDesignGenerator, type ChatModel, type ChatRequest, type ModelEvent } from '@zest/providers';
import { BrowserManager, PreviewManager, resolveBrowser, type DiagnosticReport, type NamedViewport } from '@zest/renderer';
import { BackupStore, WorkspaceBoundary } from '@zest/workspace';
import { startJuiceFixture, type FixtureJob, type JuiceFixture } from '../../../tests/fixtures/juice-fixture-server.js';

const platform = currentPlatformContext();
const VIEWPORTS: NamedViewport[] = [
  { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
];
const fastRetry = { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 5, jitter: false };

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pricing</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1d1f1a;background:#fff}main{max-width:960px;margin:0 auto;padding:32px 24px}</style></head>
<body><main><h1>Pricing</h1><p>Simple plans for small teams.</p>${body}</main></body></html>`;
}
const CLEAN = page('');
const OVERFLOW = page('<div style="width:1800px;height:8px;background:#ddd"></div>');
const OVERFLOW_AND_ALT = page('<div style="width:1800px;height:8px;background:#ddd"></div><img src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==" width="20" height="20">');
const MISSING_ALT = page('<img src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==" width="20" height="20">');

let browserPath: string | undefined;
try {
  browserPath = (await resolveBrowser({ ctx: platform })).executablePath;
} catch {
  browserPath = undefined;
}

let base: string;
let root: string;
let fixture: JuiceFixture | undefined;
let browser: BrowserManager | undefined;
let previews: PreviewManager;
let asked: string[];

beforeAll(() => {
  if (browserPath) browser = new BrowserManager({ ctx: platform, executablePath: browserPath });
});
afterAll(async () => {
  await browser?.close();
});
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-pipeline-')));
  root = path.join(base, 'project');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'theme.css'), ':root{--color-brand:#0b5fff;--space-4:16px}');
  await writeFile(path.join(root, 'ZEST.md'), 'Use the brand blue for primary actions only.');
  previews = new PreviewManager();
  asked = [];
});
afterEach(async () => {
  await previews.stopAll();
  await fixture?.close();
  fixture = undefined;
  await rm(base, { recursive: true, force: true });
});

async function services(render: (job: FixtureJob) => string, mode: PermissionMode = 'unrestricted', extra: Partial<PipelineServices> = {}): Promise<PipelineServices> {
  fixture = await startJuiceFixture({ render });
  const generator = new JuiceDesignGenerator({ apiKey: fixture.apiKey, baseUrl: fixture.baseUrl, pollIntervalMs: 5, unsafeAllowFastPolling: true, retryPolicy: fastRetry });
  const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
  const permissions = new PermissionManager({
    policy: { mode, allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] },
    prompter: async (p) => {
      asked.push(p.check.summary);
      return 'allow_once';
    },
  });
  return {
    generator,
    workspace,
    permissions,
    backups: new BackupStore(path.join(root, '.zest', 'cache'), 'run_test'),
    ...(browser ? { renderer: { browser, previews, screenshotDir: path.join(root, '.zest', 'screenshots', 'run_test'), viewports: VIEWPORTS } } : {}),
    ...extra,
  };
}

const budgets = (maxDesignGenerations: number, maxRefinements: number) => ({ maxDesignGenerations, maxRefinements, maxDurationMs: 120_000 });

describe('briefs and acceptance (pure)', () => {
  it('keeps the request whole and cuts context to the generator limit', () => {
    const tokens = { tokens: Array.from({ length: 500 }, (_, i) => ({ name: `--c-${i}`, value: '#000', category: 'color' as const, source: 'a.css:1', scope: ':root' })), sources: ['a.css'], skipped: [] };
    const brief = composeBrief({ requirement: 'A pricing page for a bakery.', tokens, criteria: DEFAULT_CRITERIA, maxChars: 3000 });
    expect(brief.startsWith('A pricing page for a bakery.')).toBe(true);
    expect(brief.length).toBeLessThanOrEqual(3000);
    expect(brief).toContain('--c-0: #000');
  });

  it('blocks on errors by default, honors ignore, and reports unjudged requirements as unverified', () => {
    const report = (kinds: Array<[string, 'error' | 'warning']>): DiagnosticReport => ({
      url: 'x',
      viewport: { name: 'mobile', width: 390, height: 844 },
      document: { width: 390, height: 900, title: '', lang: 'en' },
      findings: kinds.map(([kind, severity]) => ({ kind, severity, selector: null, rect: null, message: kind, details: {} })),
      counts: {},
      textElements: 1,
      contrastUnmeasured: 0,
    });
    const criteria = { ...DEFAULT_CRITERIA, requirements: ['Shows three plans'] };
    const a = evaluateAcceptance([report([['small-text', 'warning'], ['low-contrast', 'error']])], undefined, criteria);
    expect(a).toMatchObject({ passed: false, unverifiedRequirements: ['Shows three plans'] });
    expect(a.blocking.map((f) => f.kind)).toEqual(['low-contrast']);
    expect(evaluateAcceptance([report([['low-contrast', 'error']])], undefined, { ...criteria, ignore: ['low-contrast'] }).passed).toBe(true);
    const unmet = evaluateAcceptance([report([])], { summary: '', findings: [], requirements: [{ requirement: 'shows three plans', verdict: 'not_met', evidence: 'two cards' }] }, criteria);
    expect(unmet).toMatchObject({ passed: false, unmetRequirements: ['Shows three plans'] });
    const brief = refinementBrief({ originalBrief: 'orig', acceptance: unmet, suggestions: [], iteration: 1, maxChars: 32_000 });
    expect(brief).toContain('Requirement not met: Shows three plans');
  });
});

describe.skipIf(!browserPath)('design pipeline against the Juice fixture', () => {
  it('writes, renders, finds a seeded defect, regenerates with reference_ids, and is accepted', async () => {
    const s = await services((job) => (job.referenceIds.length === 0 ? OVERFLOW : CLEAN));
    const events: PipelineEvent[] = [];
    const result = await runDesignPipeline(
      { requirement: 'A pricing page for a bakery with three plans.', output: 'designs/pricing.html', budgets: budgets(4, 3), onEvent: (e) => events.push(e) },
      s,
    );
    expect(result).toMatchObject({ status: 'accepted', stopReason: 'accepted', output: 'designs/pricing.html', delivered: 2, generations: 2 });
    expect(await readFile(path.join(root, 'designs', 'pricing.html'), 'utf8')).toBe(CLEAN);

    const first = result.iterations[0]!;
    expect(first.acceptance!.blocking.map((f) => [f.viewport, f.kind])).toEqual([
      ['desktop', 'horizontal-overflow'],
      ['mobile', 'horizontal-overflow'],
    ]);
    for (const shot of first.screenshots) expect(existsSync(shot.path)).toBe(true);

    const creates = fixture!.requests.filter((r) => r.method === 'POST' && r.path === '/v1/generations').map((r) => r.body as { prompt: string; images?: string[]; reference_ids?: string[] });
    expect(creates).toHaveLength(2);
    expect(creates[0]!.prompt).toContain('A pricing page for a bakery with three plans.');
    expect(creates[0]!.prompt).toContain('--color-brand: #0b5fff');
    expect(creates[0]!.prompt).toContain('Use the brand blue for primary actions only.');
    expect(creates[0]!.reference_ids ?? []).toEqual([]);
    expect(creates[1]!.reference_ids).toEqual([first.generationId]);
    expect(creates[1]!.prompt).toContain('horizontal-overflow');
    // Screenshots of the page go back as images; the failing viewport first.
    expect(creates[1]!.images).toHaveLength(2);
    expect(creates[1]!.images![0]).toMatch(/^data:image\/jpeg;base64,/);

    const phases = events.filter((e) => e.type === 'phase').map((e) => (e as { phase: string }).phase);
    expect(phases).toEqual(['understand', 'inspect', 'plan', 'generate', 'render', 'evaluate', 'refine', 'render', 'evaluate', 'deliver']);
    const writes = events.filter((e): e is Extract<PipelineEvent, { type: 'file_written' }> => e.type === 'file_written');
    expect(writes.map((w) => w.backup === null)).toEqual([true, false]);
    expect(events.some((e) => e.type === 'critique_skipped')).toBe(true);
  }, 90_000);

  it('stops at the refinement budget and at the generation budget', async () => {
    let s = await services(() => OVERFLOW);
    const byRefinements = await runDesignPipeline({ requirement: 'A page.', output: 'a.html', budgets: budgets(5, 1) }, s);
    expect(byRefinements).toMatchObject({ status: 'stopped', stopReason: 'max_refinements', generations: 2 });
    await fixture!.close();

    s = await services(() => OVERFLOW);
    const byGenerations = await runDesignPipeline({ requirement: 'A page.', output: 'b.html', budgets: budgets(1, 5) }, s);
    expect(byGenerations).toMatchObject({ status: 'stopped', stopReason: 'max_design_generations', generations: 1 });
    expect(fixture!.jobs.size).toBe(1);
  }, 90_000);

  it('delivers the round with the fewest blocking problems', async () => {
    const s = await services((job) => (job.referenceIds.length === 0 ? MISSING_ALT : OVERFLOW_AND_ALT));
    const events: PipelineEvent[] = [];
    const result = await runDesignPipeline({ requirement: 'A page.', output: 'c.html', budgets: budgets(3, 1), onEvent: (e) => events.push(e) }, s);
    expect(result).toMatchObject({ status: 'stopped', delivered: 1 });
    expect(await readFile(path.join(root, 'c.html'), 'utf8')).toBe(MISSING_ALT);
    expect(events.some((e) => e.type === 'decision' && e.decision === 'Deliver round 1 instead of round 2')).toBe(true);
  }, 90_000);

  it('uses the vision model: its major findings block, its requirement verdicts count', async () => {
    const requests: ChatRequest[] = [];
    const answers = [
      { summary: 'Plans are hard to compare.', findings: [{ severity: 'major', area: 'hierarchy', viewport: null, location: 'plan cards', issue: 'Prices are smaller than plan names.', suggestion: 'Make prices the largest text in each card.' }], requirements: [{ requirement: 'Prices are prominent', verdict: 'not_met', evidence: 'small prices' }] },
      { summary: 'Clear.', findings: [], requirements: [{ requirement: 'Prices are prominent', verdict: 'met', evidence: 'large prices' }] },
    ];
    const critic = scriptedModel(requests, answers.map((a) => JSON.stringify(a)));
    const s = await services(() => CLEAN, 'unrestricted', { critic });
    const result = await runDesignPipeline(
      { requirement: 'A pricing page.', output: 'd.html', budgets: budgets(3, 2), criteria: { requirements: ['Prices are prominent'] } },
      s,
    );
    expect(result).toMatchObject({ status: 'accepted', generations: 2 });
    expect(result.iterations[0]!.acceptance).toMatchObject({ passed: false, unmetRequirements: ['Prices are prominent'] });
    const images = requests[0]!.messages[0]!.content.filter((p) => p.type === 'image');
    expect(images).toHaveLength(2);
    const create2 = fixture!.requests.filter((r) => r.method === 'POST' && r.path === '/v1/generations')[1]!.body as { prompt: string };
    expect(create2.prompt).toContain('Make prices the largest text in each card.');
  }, 90_000);

  it('asks for the write first and generates nothing when it is refused', async () => {
    const s = await services(() => CLEAN, 'read-only');
    await expect(runDesignPipeline({ requirement: 'A page.', output: 'e.html', budgets: budgets(2, 1) }, s)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(fixture!.jobs.size).toBe(0);
    await expect(runDesignPipeline({ requirement: 'A page.', output: '../outside.html', budgets: budgets(2, 1) }, s)).rejects.toMatchObject({ code: 'workspace_boundary' });
  }, 30_000);

  it('downloads hosted images next to the page after asking for the host', async () => {
    const s = await services((job) => page(`<img src="${fixture!.url}/assets/${job.id}/0.jpg" alt="Bread" width="30" height="30">`), 'workspace-auto');
    const result = await runDesignPipeline({ requirement: 'A page.', output: 'site/f.html', budgets: budgets(1, 0), assets: 'local' }, s);
    expect(result.status).toBe('accepted');
    const html = await readFile(path.join(root, 'site', 'f.html'), 'utf8');
    expect(html).toContain('src="f-assets/01.jpg"');
    expect(existsSync(path.join(root, 'site', 'f-assets', '01.jpg'))).toBe(true);
    expect(asked).toEqual([expect.stringMatching(/^Download the design's images from 127\.0\.0\.1:\d+$/)]);
  }, 60_000);
});

describe.skipIf(!browserPath)('design pipeline with a chat model as the generator', () => {
  it('generates with any chat model and refines by sending the current page back as HTML', async () => {
    const requests: ChatRequest[] = [];
    const replies = ['```html\n' + OVERFLOW + '\n```', '```html\n' + CLEAN + '\n```'];
    const designer: ChatModel = {
      ...scriptedModel(requests, replies),
      provider: 'local',
      model: 'designer-1',
      capabilities: { streaming: true, toolCalling: true, imageInput: false, structuredOutput: false, reasoning: false, contextWindow: 64_000, maxOutputTokens: 16_000 },
    };
    const s = await services(() => CLEAN);
    s.generator = new ChatDesignGenerator(designer);
    const events: PipelineEvent[] = [];
    const result = await runDesignPipeline({ requirement: 'A pricing page for a bakery with three plans.', output: 'designs/chat.html', budgets: budgets(3, 2), onEvent: (e) => events.push(e) }, s);
    expect(result).toMatchObject({ status: 'accepted', generations: 2 });
    expect(await readFile(path.join(root, 'designs', 'chat.html'), 'utf8')).toBe(CLEAN);
    // Nothing went to the design service; the chat model got the output contract, then the page to revise.
    expect(fixture!.jobs.size).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.system).toBe(CHAT_DESIGN_SYSTEM);
    const second = textOf(requests[1]!.messages[0]!);
    expect(second).toContain('horizontal-overflow');
    expect(second).toContain('## The current page');
    expect(second).toContain('width:1800px');
    // The model takes no images (maxImages 0), so the pipeline sent the findings as text and no screenshots.
    expect(requests[1]!.messages[0]!.content.some((part) => part.type === 'image')).toBe(false);
    expect(events.filter((e) => e.type === 'design_generated')).toHaveLength(2);
  }, 90_000);
});

describe('design pipeline without a browser', () => {
  it('writes the page and reports it as unverified', async () => {
    const s = await services(() => CLEAN);
    delete s.renderer;
    const result = await runDesignPipeline({ requirement: 'A page.', output: 'g.html', budgets: budgets(2, 2) }, s);
    expect(result).toMatchObject({ status: 'unverified', stopReason: 'no_renderer', generations: 1, acceptance: null });
    expect(await readFile(path.join(root, 'g.html'), 'utf8')).toBe(CLEAN);
  }, 30_000);
});

/** A chat model that answers with the given texts in order. */
function scriptedModel(requests: ChatRequest[], texts: string[]): ChatModel {
  let i = 0;
  return {
    provider: 'scripted',
    model: 'critic-1',
    capabilities: { streaming: true, toolCalling: false, imageInput: true, structuredOutput: false, reasoning: false, contextWindow: 100_000, maxOutputTokens: 4000 },
    async *stream(request: ChatRequest): AsyncIterable<ModelEvent> {
      requests.push(request);
      const text = texts[Math.min(i++, texts.length - 1)]!;
      const message: Message = { role: 'assistant', content: [{ type: 'text', text }] };
      yield { type: 'text_delta', text };
      yield { type: 'message_complete', message, stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50 }, model: 'critic-1' };
    },
  };
}
