import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ZestError, type ImageMediaType } from '@zest/core';
import { runtimeFinding, type DiagnosticReport, type Finding, type NamedViewport, type RenderSession } from '@zest/renderer';
import { compareScreenshots } from '@zest/vision';
import { inspectProject, toPosix, zestLayout } from '@zest/workspace';
import { scrubbedEnv } from './command.js';
import { defineTool, type ModelContent, type RendererServices, type ToolCallContext } from './types.js';

/** Images above this are re-encoded as JPEG for the model (providers cap base64 images near 5 MB). */
const MODEL_IMAGE_BYTES = 3_500_000;

const ACCESSIBILITY_KINDS = new Set(['low-contrast', 'missing-alt', 'unlabeled-control', 'small-target', 'small-text', 'missing-lang']);
const LAYOUT_KINDS = new Set(['horizontal-overflow', 'clipped-text', 'overlapping-text', 'broken-image', 'console-error', 'page-error', 'failed-request']);

function renderer(ctx: ToolCallContext): RendererServices {
  if (!ctx.renderer) {
    throw new ZestError('browser_unavailable', 'The browser tools are not available in this run.', {
      hint: 'Run `zest doctor` to check that a Chromium-based browser is installed.',
    });
  }
  return ctx.renderer;
}

function viewportNamed(r: RendererServices, name: string): NamedViewport {
  const vp = r.viewports.find((v) => v.name === name);
  if (!vp) throw new ZestError('invalid_request', `There is no viewport "${name}". Known viewports: ${r.viewports.map((v) => v.name).join(', ')}.`);
  return vp;
}

function defaultViewport(r: RendererServices): NamedViewport {
  const vp = r.viewports[0];
  if (!vp) throw new ZestError('config_invalid', 'No viewports are configured (renderer.viewports).');
  return vp;
}

/** The session with a loaded page, or an error telling the model to open one. */
async function loadedSession(r: RendererServices): Promise<RenderSession> {
  if (!r.browser.hasSession) throw new ZestError('invalid_request', 'No page is open. Open one with browser_navigate first.');
  const session = await r.browser.current(defaultViewport(r));
  if (!session.url || session.url === 'about:blank') throw new ZestError('invalid_request', 'No page is open. Open one with browser_navigate first.');
  return session;
}

function rel(ctx: ToolCallContext, absolute: string): string {
  return toPosix(path.relative(ctx.workspace.root, absolute)) || '.';
}

type PreviewPlan = { kind: 'dev'; dir: string; command: string } | { kind: 'static'; dir: string };

const ViewportOut = z.object({ name: z.string(), width: z.number(), height: z.number(), deviceScaleFactor: z.number(), mobile: z.boolean() });

const FindingOut = z.object({
  kind: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  selector: z.string().nullable(),
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).nullable(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()),
});

function findingLines(findings: readonly Finding[]): string[] {
  return findings.map((f) => `- [${f.severity}] ${f.kind}${f.selector ? ` at ${f.selector}` : ''}: ${f.message}`);
}

function countLine(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? 'No findings.' : `Findings: ${entries.map(([k, n]) => `${k} ×${n}`).join(', ')}.`;
}

/** Captures at each viewport, then returns to the viewport the session started at. */
async function atViewports<T>(r: RendererServices, names: readonly string[] | undefined, each: (session: RenderSession, vp: NamedViewport) => Promise<T>): Promise<T[]> {
  let session = await loadedSession(r);
  const original = session.viewport;
  const targets = names && names.length > 0 ? names.map((n) => viewportNamed(r, n)) : [original];
  const out: T[] = [];
  try {
    for (const vp of targets) {
      if (vp.name !== session.viewport.name || vp.width !== session.viewport.width || vp.height !== session.viewport.height) session = await r.browser.resize(vp);
      out.push(await each(session, vp));
    }
  } finally {
    if (session.viewport !== original) await r.browser.resize(original);
  }
  return out;
}

// ---------------------------------------------------------------------------

export const startPreviewTool = defineTool({
  name: 'start_preview',
  description:
    "Start a local preview of the project: the project's dev server (preview.command, or the dev script in package.json), or a static server for a folder of HTML files. " +
    'Returns a preview id and URL to open with browser_navigate. Starting the same preview again returns the running one. Previews are stopped when the run ends.',
  readOnly: false,
  timeoutMs: 11 * 60_000,
  input: z.strictObject({
    mode: z.enum(['auto', 'dev', 'static']).default('auto').describe('"auto": the dev server if the project has one, else a static server.'),
    command: z.string().min(1).max(2000).optional().describe('Dev-server command. Default: preview.command from the configuration, else the dev script from package.json.'),
    path: z.string().default('.').describe('Folder relative to the workspace root: the folder to serve (static) or to run the command in (dev).'),
  }),
  output: z.object({
    id: z.string(),
    kind: z.enum(['static', 'dev']),
    url: z.string(),
    root: z.string(),
    command: z.string().optional(),
    reused: z.boolean(),
  }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    const dir = await ctx.workspace.resolveInside(input.path);
    if (!dir.exists || !(await stat(dir.real)).isDirectory()) throw new ZestError('invalid_request', `${input.path} is not a folder in the workspace.`);
    let command: string | undefined;
    if (input.mode !== 'static') {
      command = input.command ?? r.preview.command ?? (await inspectProject(dir.real)).devCommand ?? undefined;
      if (!command && input.mode === 'dev') {
        throw new ZestError('invalid_request', `No dev-server command was found for ${dir.relative}.`, { hint: 'Pass command, or set preview.command in the configuration.' });
      }
    }
    if (command) {
      return { checks: [{ effect: 'execute', summary: `Start the dev server \`${command}\`${dir.relative === '.' ? '' : ` in ${dir.relative}`}`, command }], state: { kind: 'dev', dir: dir.real, command } as PreviewPlan };
    }
    return { checks: [{ effect: 'read', summary: `Serve ${dir.relative} on 127.0.0.1`, paths: [{ path: dir.real, inside: true }] }], state: { kind: 'static', dir: dir.real } as PreviewPlan };
  },
  async run(_input, state, ctx) {
    const r = renderer(ctx);
    const before = new Set(r.previews.list().map((p) => p.id));
    let active = true;
    try {
      const info =
        state.kind === 'static'
          ? await r.previews.startStatic(state.dir)
          : await r.previews.startDev({
              command: state.command,
              cwd: state.dir,
              env: scrubbedEnv(ctx.platform.env, ctx.scrubEnv, ctx.platform.platform === 'win32'),
              shell: ctx.shell,
              ...(r.preview.url ? { url: r.preview.url } : {}),
              startTimeoutMs: r.preview.startTimeoutMs,
              signal: ctx.signal,
              // Output after the call returns belongs to the server, not to this call.
              onOutput: (chunk) => active && ctx.progress(chunk),
            });
      return { id: info.id, kind: info.kind, url: info.url, root: rel(ctx, info.root), ...(info.command ? { command: info.command } : {}), reused: before.has(info.id) };
    } finally {
      active = false;
    }
  },
  toModel(o) {
    const what = o.kind === 'dev' ? `Dev server \`${o.command}\`` : `Static server for ${o.root}`;
    return [{ type: 'text', text: `${what} ${o.reused ? 'is already running' : 'started'} at ${o.url} (id ${o.id}).` }];
  },
});

export const stopPreviewTool = defineTool({
  name: 'stop_preview',
  description: 'Stop a preview started with start_preview (its whole process tree), or all previews when no id is given.',
  readOnly: false,
  input: z.strictObject({ id: z.string().optional().describe('The preview to stop. Omitted: all previews.') }),
  output: z.object({ stopped: z.array(z.string()) }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    if (input.id && !r.previews.get(input.id)) {
      const running = r.previews.list().map((p) => p.id);
      throw new ZestError('not_found', `There is no running preview ${input.id}.${running.length ? ` Running: ${running.join(', ')}.` : ''}`);
    }
    // Stopping a process this run started needs no permission.
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const r = renderer(ctx);
    if (input.id) {
      await r.previews.stop(input.id);
      return { stopped: [input.id] };
    }
    const ids = r.previews.list().map((p) => p.id);
    await r.previews.stopAll();
    return { stopped: ids };
  },
  toModel(o) {
    return [{ type: 'text', text: o.stopped.length ? `Stopped ${o.stopped.join(', ')}.` : 'No previews were running.' }];
  },
});

type NavTarget = { kind: 'url'; url: string } | { kind: 'preview'; id: string; rest: string } | { kind: 'file'; real: string; relative: string };

export const browserNavigateTool = defineTool({
  name: 'browser_navigate',
  description:
    'Open a page in the browser. The target is a URL, a preview id from start_preview with an optional path (e.g. "preview_1/pricing"), ' +
    'or an HTML file in the workspace (e.g. "dist/index.html"), which is served from the workspace root so its relative links work. ' +
    'Console messages are collected from this point on.',
  readOnly: false,
  input: z.strictObject({
    target: z.string().min(1).max(4000),
    viewport: z.string().optional().describe('Viewport preset to open the page at (renderer.viewports). Default: the current one, or the first preset.'),
  }),
  output: z.object({
    url: z.string(),
    status: z.number().nullable(),
    title: z.string(),
    loadMs: z.number(),
    viewport: ViewportOut,
    errors: z.number(),
  }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    if (input.viewport) viewportNamed(r, input.viewport);
    const t = input.target.trim();
    if (/^(https?|file):/i.test(t) || t === 'about:blank') {
      if (/^file:/i.test(t)) {
        let file: string;
        try {
          file = fileURLToPath(t);
        } catch {
          throw new ZestError('invalid_request', `${t} is not a valid file URL.`);
        }
        const resolved = await ctx.workspace.resolve(file);
        return {
          checks: [{ effect: 'browser', summary: `Open ${t} in the browser`, url: t, paths: [{ path: resolved.real, inside: resolved.inside }] }],
          state: { kind: 'url', url: t } as NavTarget,
        };
      }
      return { checks: [{ effect: 'browser', summary: `Open ${t} in the browser`, url: t }], state: { kind: 'url', url: t } as NavTarget };
    }
    const preview = /^(preview_\d+)(\/.*)?$/.exec(t);
    if (preview) {
      const info = r.previews.get(preview[1]!);
      if (!info) throw new ZestError('not_found', `There is no running preview ${preview[1]}. Start one with start_preview.`);
      const url = new URL((preview[2] ?? '/').replace(/^\//, ''), info.url).href;
      return { checks: [{ effect: 'browser', summary: `Open ${url} in the browser`, url }], state: { kind: 'preview', id: info.id, rest: preview[2] ?? '/' } as NavTarget };
    }
    const file = await ctx.workspace.resolveInside(t);
    if (!file.exists || !(await stat(file.real)).isFile()) throw new ZestError('not_found', `${t} is not a URL, a preview id, or a file in the workspace.`);
    return {
      checks: [
        { effect: 'read', summary: `Serve ${file.relative} on 127.0.0.1`, paths: [{ path: file.real, inside: true }] },
        { effect: 'browser', summary: `Open ${file.relative} in the browser`, url: 'http://127.0.0.1/' },
      ],
      state: { kind: 'file', real: file.real, relative: file.relative } as NavTarget,
    };
  },
  async run(input, target, ctx) {
    const r = renderer(ctx);
    let url: string;
    if (target.kind === 'url') url = target.url;
    else if (target.kind === 'preview') {
      const info = r.previews.get(target.id);
      if (!info) throw new ZestError('not_found', `The preview ${target.id} stopped.`);
      url = new URL(target.rest.replace(/^\//, ''), info.url).href;
    } else {
      const info = await r.previews.startStatic(ctx.workspace.root);
      url = new URL(toPosix(path.relative(info.root, target.real)).split('/').map(encodeURIComponent).join('/'), info.url).href;
    }
    let session: RenderSession;
    if (input.viewport) session = await r.browser.resize(viewportNamed(r, input.viewport));
    else session = await r.browser.current(defaultViewport(r));
    const nav = await session.navigate(url);
    const errors = session.consoleEntries().filter((e) => runtimeFinding(e)?.severity === 'error').length;
    return { ...nav, viewport: { ...session.viewport }, errors };
  },
  toModel(o) {
    const vp = `${o.viewport.name} ${o.viewport.width}×${o.viewport.height}`;
    const errors = o.errors ? ` ${o.errors} error${o.errors === 1 ? '' : 's'} so far (see browser_console).` : '';
    return [{ type: 'text', text: `Opened ${o.url} (${o.status ?? 'no status'}, "${o.title}", ${o.loadMs} ms) at ${vp}.${errors}` }];
  },
});

async function freeName(dir: string, base: string): Promise<string> {
  let names: Set<string>;
  try {
    names = new Set(await readdir(dir));
  } catch {
    names = new Set();
  }
  for (let i = 1; ; i++) {
    const name = i === 1 ? `${base}.png` : `${base}-${i}.png`;
    if (!names.has(name)) return path.join(dir, name);
  }
}

const ShotOut = z.object({
  viewport: z.string(),
  path: z.string(),
  width: z.number(),
  height: z.number(),
  bytes: z.number(),
  fullPage: z.boolean(),
  cropped: z.boolean(),
  /** The image as the model sees it (PNG, or JPEG when the PNG is large). */
  image: z.object({ mediaType: z.enum(['image/png', 'image/jpeg']), data: z.string() }),
});

export const browserScreenshotTool = defineTool({
  name: 'browser_screenshot',
  description:
    'Capture the open page and look at it: the full page (default), the viewport only, or one element (selector). ' +
    'Give several viewport presets to check a responsive layout; the page returns to its current viewport afterwards. ' +
    'Images are saved under .zest/screenshots for compare_screenshots. Pages taller than 7680 device pixels are cut.',
  readOnly: false,
  timeoutMs: 120_000,
  input: z.strictObject({
    viewports: z.array(z.string()).min(1).max(6).optional().describe('Viewport presets, e.g. ["desktop", "mobile"]. Default: the current viewport.'),
    fullPage: z.boolean().default(true),
    selector: z.string().max(1000).optional().describe('Capture only the first element matching this CSS selector.'),
    name: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,60}$/)
      .optional()
      .describe('File name prefix, e.g. "hero-before".'),
  }),
  output: z.object({ url: z.string(), shots: z.array(ShotOut) }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    for (const name of input.viewports ?? []) viewportNamed(r, name);
    // Screenshots go to Zest's own state folder; no user file changes.
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const r = renderer(ctx);
    let url = '';
    const shots = await atViewports(r, input.viewports, async (session, vp) => {
      url = session.url;
      const file = await freeName(r.screenshotDir, `${input.name ?? 'shot'}-${vp.name}`);
      const opts = { fullPage: input.fullPage, ...(input.selector ? { selector: input.selector } : {}) };
      const shot = await session.screenshot({ ...opts, file });
      const forModel = shot.bytes > MODEL_IMAGE_BYTES ? await session.screenshot({ ...opts, type: 'jpeg', quality: 70 }) : shot;
      return {
        viewport: vp.name,
        path: rel(ctx, file),
        width: shot.width,
        height: shot.height,
        bytes: shot.bytes,
        fullPage: shot.fullPage,
        cropped: shot.cropped,
        image: { mediaType: forModel.mediaType, data: forModel.data.toString('base64') },
      };
    });
    return { url, shots };
  },
  toModel(o) {
    const content: ModelContent = [];
    for (const s of o.shots) {
      const note = s.cropped ? ' (cut at the image size limit)' : '';
      content.push({ type: 'text', text: `${s.viewport}: ${s.width}×${s.height} px, saved to ${s.path}${note}` });
      content.push({ type: 'image', source: { kind: 'base64', mediaType: s.image.mediaType as ImageMediaType, data: s.image.data }, label: s.path });
    }
    return content;
  },
});

export const browserInspectTool = defineTool({
  name: 'browser_inspect',
  description:
    'Inspect elements of the open page matching a CSS selector: tag, text, key attributes, position and size, visibility, and the computed styles that matter for design (box model, typography, color, layout).',
  readOnly: true,
  input: z.strictObject({
    selector: z.string().min(1).max(1000),
    limit: z.number().int().min(1).max(50).default(10),
  }),
  output: z.object({ url: z.string(), total: z.number(), elements: z.array(z.record(z.string(), z.unknown())) }),
  async prepare() {
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const session = await loadedSession(renderer(ctx));
    const result = await session.inspect(input.selector, input.limit);
    return { url: session.url, ...result };
  },
});

export const browserEvaluateTool = defineTool({
  name: 'browser_evaluate',
  description:
    'Run a JavaScript expression in the open page and return its JSON value; promises are awaited. Use it to interact (click, type, hover, open menus) ' +
    'or to measure something the other inspection tools do not cover. Example: `document.querySelector("button.menu").click()`. ' +
    'Prefer browser_inspect, inspect_layout and inspect_accessibility for measurements.',
  readOnly: false,
  input: z.strictObject({
    expression: z.string().min(1).max(20_000),
  }),
  output: z.object({ url: z.string(), value: z.unknown() }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    const session = await loadedSession(r);
    const preview = input.expression.length > 160 ? `${input.expression.slice(0, 157)}…` : input.expression;
    return { checks: [{ effect: 'script', summary: `Run JavaScript in ${session.url}: ${preview}`, url: session.url }], state: undefined };
  },
  async run(input, _s, ctx) {
    const session = await loadedSession(renderer(ctx));
    const value = await session.evaluate(input.expression);
    await session.settle();
    return { url: session.url, value: value === undefined ? null : value };
  },
  toModel(o) {
    const text = JSON.stringify(o.value, null, 2) ?? 'null';
    return [{ type: 'text', text: `Result (page now at ${o.url}):\n${text}` }];
  },
});

const CONSOLE_LEVELS = ['error', 'warning', 'info', 'log', 'debug'] as const;

export const browserConsoleTool = defineTool({
  name: 'browser_console',
  description: 'Console messages, uncaught exceptions and failed requests of the open page since it was opened.',
  readOnly: true,
  input: z.strictObject({
    levels: z.array(z.enum(CONSOLE_LEVELS)).optional().describe('Only these levels. Default: all.'),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({
    url: z.string().nullable(),
    total: z.number(),
    entries: z.array(z.object({ kind: z.string(), level: z.enum(CONSOLE_LEVELS), text: z.string(), url: z.string().optional() })),
  }),
  async prepare() {
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const r = renderer(ctx);
    if (!r.browser.hasSession) return { url: null, total: 0, entries: [] };
    const session = await r.browser.current(defaultViewport(r));
    const all = session.consoleEntries().filter((e) => !input.levels || input.levels.includes(e.level));
    return {
      url: session.url,
      total: all.length,
      entries: all.slice(-input.limit).map((e) => ({ kind: e.kind, level: e.level, text: e.text, ...(e.url ? { url: e.url } : {}) })),
    };
  },
  toModel(o) {
    if (o.url === null) return [{ type: 'text', text: 'No page is open.' }];
    if (o.total === 0) return [{ type: 'text', text: `No messages from ${o.url}.` }];
    const lines = o.entries.map((e) => `[${e.level}] ${e.kind === 'console' ? '' : `${e.kind}: `}${e.text}`);
    const shown = o.entries.length < o.total ? ` (last ${o.entries.length} of ${o.total})` : '';
    return [{ type: 'text', text: `Messages from ${o.url}${shown}:\n${lines.join('\n')}` }];
  },
});

export const browserResizeTool = defineTool({
  name: 'browser_resize',
  description: 'Change the browser viewport to a preset (e.g. "mobile") or to a custom size. The open page stays open (it is reloaded when switching between desktop and mobile emulation).',
  readOnly: false,
  input: z
    .strictObject({
      viewport: z.string().optional().describe('A preset from renderer.viewports.'),
      width: z.number().int().min(200).max(7680).optional(),
      height: z.number().int().min(200).max(4320).optional(),
      deviceScaleFactor: z.number().min(1).max(4).optional(),
      mobile: z.boolean().optional(),
    })
    .refine((v) => (v.viewport !== undefined) !== (v.width !== undefined && v.height !== undefined), { message: 'Give either viewport, or width and height.' }),
  output: z.object({ viewport: ViewportOut, url: z.string().nullable() }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    if (input.viewport) viewportNamed(r, input.viewport);
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const r = renderer(ctx);
    const vp: NamedViewport = input.viewport
      ? viewportNamed(r, input.viewport)
      : { name: `${input.width}x${input.height}`, width: input.width!, height: input.height!, deviceScaleFactor: input.deviceScaleFactor ?? 1, mobile: input.mobile ?? false };
    const session = await r.browser.resize(vp);
    return { viewport: { ...session.viewport }, url: session.url && session.url !== 'about:blank' ? session.url : null };
  },
  toModel(o) {
    const v = o.viewport;
    return [{ type: 'text', text: `Viewport is now ${v.name}: ${v.width}×${v.height} @${v.deviceScaleFactor}x${v.mobile ? ', mobile' : ''}.` }];
  },
});

function onlyKinds(report: DiagnosticReport, kinds: ReadonlySet<string>): { findings: Finding[]; counts: Record<string, number> } {
  const counts = Object.fromEntries(Object.entries(report.counts).filter(([k]) => kinds.has(k)));
  return { findings: report.findings.filter((f) => kinds.has(f.kind)), counts };
}

export const inspectAccessibilityTool = defineTool({
  name: 'inspect_accessibility',
  description:
    'Automated accessibility checks of the open page: text contrast (WCAG 2.2 SC 1.4.3), images without alt text, form fields and buttons without a name, ' +
    'touch targets under 24×24 px (SC 2.5.8), small text and a missing page language; plus the accessibility tree. ' +
    'Automated checks find a subset of problems; they are not a full WCAG audit. Text over images or gradients is counted, not measured.',
  readOnly: true,
  input: z.strictObject({
    tree: z.boolean().default(true).describe('Include the accessibility tree (ARIA snapshot).'),
    selector: z.string().max(1000).default('body').describe('Root of the accessibility tree.'),
  }),
  output: z.object({
    url: z.string(),
    viewport: z.string(),
    findings: z.array(FindingOut),
    counts: z.record(z.string(), z.number()),
    contrastUnmeasured: z.number(),
    tree: z.string().nullable(),
  }),
  async prepare() {
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const session = await loadedSession(renderer(ctx));
    const report = await session.diagnostics({ checkTargets: true });
    const { findings, counts } = onlyKinds(report, ACCESSIBILITY_KINDS);
    if (!report.document.lang) {
      findings.unshift({ kind: 'missing-lang', severity: 'error', selector: 'html', rect: null, message: 'The page has no lang attribute, so screen readers may use the wrong language.', details: {} });
      counts['missing-lang'] = 1;
    }
    const tree = input.tree ? await session.ariaSnapshot(input.selector) : null;
    return { url: report.url, viewport: report.viewport.name, findings, counts, contrastUnmeasured: report.contrastUnmeasured, tree };
  },
  toModel(o) {
    const parts = [`Accessibility of ${o.url} at ${o.viewport}. ${countLine(o.counts)}`, ...findingLines(o.findings)];
    if (o.contrastUnmeasured > 0) parts.push(`${o.contrastUnmeasured} text element(s) sit on an image or gradient; check their contrast in a screenshot.`);
    if (o.tree) parts.push(`Accessibility tree:\n${o.tree}`);
    return [{ type: 'text', text: parts.join('\n') }];
  },
});

export const inspectLayoutTool = defineTool({
  name: 'inspect_layout',
  description:
    'Deterministic layout diagnostics of the open page: horizontal overflow, clipped and overlapping text, broken images, console errors and failed requests; ' +
    'plus measurements for reviewing consistency: type scale, font families, text and background colors, vertical spacing between blocks, left alignment edges, ' +
    'landmarks and headings, and flex/grid containers. Give several viewports to check responsiveness.',
  readOnly: false,
  timeoutMs: 120_000,
  input: z.strictObject({
    viewports: z.array(z.string()).min(1).max(6).optional().describe('Viewport presets to check. Default: the current viewport.'),
    selector: z.string().max(1000).optional().describe('Measure only this part of the page (diagnostics always cover the whole page).'),
    measurements: z.boolean().default(true).describe('Include the consistency measurements.'),
  }),
  output: z.object({
    url: z.string(),
    results: z.array(
      z.object({
        viewport: z.string(),
        width: z.number(),
        findings: z.array(FindingOut),
        counts: z.record(z.string(), z.number()),
        measurements: z.record(z.string(), z.unknown()).nullable(),
      }),
    ),
  }),
  async prepare(input, ctx) {
    const r = renderer(ctx);
    for (const name of input.viewports ?? []) viewportNamed(r, name);
    return { checks: [], state: undefined };
  },
  async run(input, _s, ctx) {
    const r = renderer(ctx);
    let url = '';
    const results = await atViewports(r, input.viewports, async (session, vp) => {
      url = session.url;
      const report = await session.diagnostics();
      const { findings, counts } = onlyKinds(report, LAYOUT_KINDS);
      const measurements = input.measurements ? await session.layout(input.selector) : null;
      return { viewport: vp.name, width: report.viewport.width, findings, counts, measurements };
    });
    return { url, results };
  },
  toModel(o) {
    const parts: string[] = [`Layout of ${o.url}.`];
    for (const res of o.results) {
      parts.push(`\n## ${res.viewport} (${res.width}px). ${countLine(res.counts)}`, ...findingLines(res.findings));
      if (res.measurements) parts.push(`Measurements:\n${JSON.stringify(res.measurements)}`);
    }
    return [{ type: 'text', text: parts.join('\n') }];
  },
});

export const compareScreenshotsTool = defineTool({
  name: 'compare_screenshots',
  description:
    'Compare two PNG screenshots pixel by pixel (anti-aliasing ignored): how many pixels changed, the bounding box of the change, and a diff image with changes in red. ' +
    'It measures change, not quality. Images of different sizes are compared over their overlapping area.',
  readOnly: true,
  input: z.strictObject({
    before: z.string().min(1).describe('PNG path relative to the workspace, e.g. a path returned by browser_screenshot.'),
    after: z.string().min(1),
    threshold: z.number().min(0).max(1).default(0.1).describe('Per-pixel color tolerance, 0 (exact) to 1.'),
  }),
  output: z.object({
    before: z.string(),
    after: z.string(),
    sameSize: z.boolean(),
    comparedArea: z.object({ width: z.number(), height: z.number() }),
    differentPixels: z.number(),
    ratio: z.number(),
    changedRegion: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).nullable(),
    diff: z.string().nullable(),
    diffImage: z.object({ mediaType: z.literal('image/png'), data: z.string() }).nullable(),
  }),
  async prepare(input, ctx) {
    const before = await ctx.workspace.resolve(input.before);
    const after = await ctx.workspace.resolve(input.after);
    for (const [name, r] of [['before', before], ['after', after]] as const) {
      if (!r.exists) throw new ZestError('not_found', `The ${name} image ${input[name]} does not exist.`);
    }
    return {
      checks: [{ effect: 'read', summary: `Compare ${input.before} with ${input.after}`, paths: [before, after].map((r) => ({ path: r.real, inside: r.inside })) }],
      state: { before: before.real, after: after.real },
    };
  },
  async run(input, state, ctx) {
    const dir = ctx.renderer?.screenshotDir ?? zestLayout(ctx.workspace.root).screenshots;
    const diffPath = await freeName(dir, `diff-${path.parse(state.before).name}-${path.parse(state.after).name}`.slice(0, 100));
    await mkdir(dir, { recursive: true });
    const result = await compareScreenshots(state.before, state.after, { diffPath, threshold: input.threshold });
    let diffImage: { mediaType: 'image/png'; data: string } | null = null;
    if (result.diffPath) {
      const bytes = await readFile(result.diffPath);
      if (bytes.length <= MODEL_IMAGE_BYTES) diffImage = { mediaType: 'image/png', data: bytes.toString('base64') };
    }
    return {
      before: input.before,
      after: input.after,
      sameSize: result.sameSize,
      comparedArea: result.comparedArea,
      differentPixels: result.differentPixels,
      ratio: result.ratio,
      changedRegion: result.changedRegion,
      diff: result.diffPath ? rel(ctx, result.diffPath) : null,
      diffImage,
    };
  },
  toModel(o) {
    const pct = (o.ratio * 100).toFixed(2);
    const region = o.changedRegion ? ` Changes lie within ${o.changedRegion.width}×${o.changedRegion.height} px at (${o.changedRegion.x}, ${o.changedRegion.y}).` : '';
    const size = o.sameSize ? '' : ` The images differ in size; ${o.comparedArea.width}×${o.comparedArea.height} px were compared.`;
    const text = o.differentPixels === 0 ? `No visible difference between ${o.before} and ${o.after}.${size}` : `${o.differentPixels} pixels (${pct}%) differ.${region}${size} Diff: ${o.diff}`;
    const content: ModelContent = [{ type: 'text', text }];
    if (o.diffImage) content.push({ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: o.diffImage.data }, label: o.diff ?? 'diff' });
    return content;
  },
});

/** The browser, preview and visual comparison tools. */
export function browserTools() {
  return [
    startPreviewTool,
    stopPreviewTool,
    browserNavigateTool,
    browserScreenshotTool,
    browserInspectTool,
    browserEvaluateTool,
    browserConsoleTool,
    browserResizeTool,
    inspectAccessibilityTool,
    inspectLayoutTool,
    compareScreenshotsTool,
  ];
}
