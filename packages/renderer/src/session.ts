import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { ZestError, type PlatformContext } from '@zest/core';
import { loadPlaywright, resolveBrowser, type ResolvedBrowser } from './browser.js';
import { DIAGNOSTICS_SCRIPT, INSPECT_SCRIPT, LAYOUT_SCRIPT, type DiagnosticsOptions } from './page-scripts.js';

export interface Viewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

export interface NamedViewport extends Viewport {
  name: string;
}

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  kind: string;
  severity: Severity;
  selector: string | null;
  rect: { x: number; y: number; width: number; height: number } | null;
  message: string;
  details: Record<string, unknown>;
}

export interface DiagnosticReport {
  url: string;
  viewport: { name: string; width: number; height: number };
  document: { width: number; height: number; title: string; lang: string | null };
  findings: Finding[];
  /** Total per kind; `findings` lists at most `maxPerKind` of each. */
  counts: Record<string, number>;
  textElements: number;
  /** Text over images or gradients, whose contrast cannot be measured from styles. */
  contrastUnmeasured: number;
}

export interface ConsoleEntry {
  kind: 'console' | 'pageerror' | 'requestfailed' | 'http-error';
  level: 'error' | 'warning' | 'info' | 'debug' | 'log';
  text: string;
  url?: string;
  at: number;
}

export interface NavigationResult {
  url: string;
  status: number | null;
  title: string;
  loadMs: number;
}

export interface ScreenshotOptions {
  /** Where to save the image; omitted, nothing is written. */
  file?: string;
  /** Whole scrollable page (default) or only the viewport. Ignored with `selector`. */
  fullPage?: boolean;
  /** Capture the first element matching this CSS selector. */
  selector?: string;
  type?: 'png' | 'jpeg';
  quality?: number;
  /** Longest edge in device pixels. Default 7680. */
  maxEdgePx?: number;
}

export interface ScreenshotResult {
  path: string | null;
  data: Buffer;
  mediaType: 'image/png' | 'image/jpeg';
  /** Device pixels. */
  width: number;
  height: number;
  bytes: number;
  fullPage: boolean;
  /** The page was larger than `maxEdgePx` and was cut. */
  cropped: boolean;
}

function pngSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 24 || buffer.readUInt32BE(12) !== 0x49484452) return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * One page in one browser context. Console messages, page errors and failed
 * requests since the last navigation are kept for diagnostics.
 */
export class RenderSession {
  readonly #context: BrowserContext;
  readonly #page: Page;
  #viewport: NamedViewport;
  #log: ConsoleEntry[] = [];
  readonly #navigationTimeoutMs: number;

  private constructor(context: BrowserContext, page: Page, viewport: NamedViewport, navigationTimeoutMs: number) {
    this.#context = context;
    this.#page = page;
    this.#viewport = viewport;
    this.#navigationTimeoutMs = navigationTimeoutMs;
    page.on('console', (msg) => {
      const type = msg.type();
      const level: ConsoleEntry['level'] = type === 'error' ? 'error' : type === 'warning' ? 'warning' : type === 'info' ? 'info' : type === 'debug' ? 'debug' : 'log';
      this.#push({ kind: 'console', level, text: msg.text().slice(0, 2000), url: msg.location().url || undefined });
    });
    page.on('pageerror', (error) => this.#push({ kind: 'pageerror', level: 'error', text: (error.stack ?? error.message).slice(0, 2000) }));
    page.on('requestfailed', (req) => {
      const failure = req.failure()?.errorText ?? 'failed';
      // Aborted by navigation away; not a defect of the page.
      if (failure.includes('ERR_ABORTED')) return;
      this.#push({ kind: 'requestfailed', level: 'error', text: `${req.method()} ${req.url()} failed: ${failure}`, url: req.url() });
    });
    page.on('response', (res) => {
      if (res.status() >= 400) this.#push({ kind: 'http-error', level: res.status() >= 500 ? 'error' : 'warning', text: `HTTP ${res.status()} for ${res.url()}`, url: res.url() });
    });
  }

  static async create(browser: Browser, viewport: NamedViewport, navigationTimeoutMs: number): Promise<RenderSession> {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
      isMobile: viewport.mobile,
      hasTouch: viewport.mobile,
      reducedMotion: 'reduce',
      colorScheme: 'light',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(navigationTimeoutMs);
    return new RenderSession(context, page, viewport, navigationTimeoutMs);
  }

  get viewport(): NamedViewport {
    return this.#viewport;
  }

  get url(): string {
    return this.#page.url();
  }

  get page(): Page {
    return this.#page;
  }

  #push(entry: Omit<ConsoleEntry, 'at'>): void {
    // Browsers request /favicon.ico on their own; a missing one is not a defect of the page.
    if (entry.url && /\/favicon\.ico(\?|$)/.test(entry.url)) return;
    this.#log.push({ ...entry, at: Date.now() });
    if (this.#log.length > 500) this.#log.splice(0, this.#log.length - 500);
  }

  consoleEntries(): ConsoleEntry[] {
    return [...this.#log];
  }

  async navigate(url: string): Promise<NavigationResult> {
    this.#log = [];
    const started = Date.now();
    let status: number | null = null;
    try {
      const response = await this.#page.goto(url, { waitUntil: 'load', timeout: this.#navigationTimeoutMs });
      status = response?.status() ?? null;
    } catch (error) {
      throw new ZestError('tool_failed', `Could not open ${url}: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    }
    await this.settle();
    return { url: this.#page.url(), status, title: await this.#page.title(), loadMs: Date.now() - started };
  }

  /** Waits for web fonts, visible images and two animation frames, so captures are stable. */
  async settle(): Promise<void> {
    await this.#page
      .evaluate(`(async () => {
        try { await document.fonts.ready; } catch {}
        const imgs = Array.from(document.images).filter((i) => !i.complete && i.loading !== 'lazy');
        await Promise.race([Promise.all(imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))), new Promise((r) => setTimeout(r, 5000))]);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`)
      .catch(() => undefined);
  }

  /** Changes the viewport. A different scale factor or mobile mode needs a new context, so the page is reopened. */
  async resize(viewport: NamedViewport): Promise<RenderSession> {
    if (viewport.deviceScaleFactor === this.#viewport.deviceScaleFactor && viewport.mobile === this.#viewport.mobile) {
      await this.#page.setViewportSize({ width: viewport.width, height: viewport.height });
      this.#viewport = viewport;
      await this.settle();
      return this;
    }
    const browser = this.#context.browser();
    if (!browser) throw new ZestError('internal', 'The browser is gone.');
    const url = this.#page.url();
    const next = await RenderSession.create(browser, viewport, this.#navigationTimeoutMs);
    if (url && url !== 'about:blank') await next.navigate(url);
    await this.close();
    return next;
  }

  /**
   * Captures the viewport, the full page, or one element. Pages longer than
   * `maxEdgePx` device pixels are cut at that height (vision models reject
   * larger images), and the result says so.
   */
  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const type = options.type ?? 'png';
    const shared = { type, ...(type === 'jpeg' ? { quality: options.quality ?? 80 } : {}), animations: 'disabled' as const, caret: 'hide' as const };
    const scale = this.#viewport.deviceScaleFactor;
    const maxCss = Math.floor((options.maxEdgePx ?? 7680) / scale);
    let buffer: Buffer;
    let width: number;
    let height: number;
    let cropped = false;
    let fullPage = false;
    if (options.selector) {
      const target = this.#page.locator(options.selector).first();
      let box: { width: number; height: number } | null;
      try {
        if ((await target.count()) === 0) throw new ZestError('not_found', `No element matches ${options.selector}.`);
        box = await target.boundingBox({ timeout: 5000 });
      } catch (error) {
        if (error instanceof ZestError) throw error;
        throw new ZestError('invalid_request', `Cannot capture ${options.selector}: ${(error as Error).message.split('\n')[0]}`, { cause: error });
      }
      if (!box) throw new ZestError('not_found', `No visible element matches ${options.selector}.`);
      buffer = await target.screenshot({ ...shared, timeout: 10_000 });
      width = Math.round(box.width * scale);
      height = Math.round(box.height * scale);
    } else {
      fullPage = options.fullPage ?? true;
      const size = (await this.#page.evaluate('({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })')) as { w: number; h: number };
      const cssW = fullPage ? Math.max(size.w, this.#viewport.width) : this.#viewport.width;
      const cssH = fullPage ? Math.max(size.h, this.#viewport.height) : this.#viewport.height;
      cropped = cssW > maxCss || cssH > maxCss;
      const clip = cropped ? { x: 0, y: 0, width: Math.min(cssW, maxCss), height: Math.min(cssH, maxCss) } : undefined;
      buffer = await this.#page.screenshot({ ...shared, fullPage, ...(clip ? { clip } : {}) });
      width = Math.round((clip?.width ?? cssW) * scale);
      height = Math.round((clip?.height ?? cssH) * scale);
    }
    const measured = type === 'png' ? pngSize(buffer) : undefined;
    if (options.file) {
      await mkdir(path.dirname(options.file), { recursive: true });
      await writeFile(options.file, buffer);
    }
    return {
      path: options.file ?? null,
      data: buffer,
      mediaType: type === 'png' ? 'image/png' : 'image/jpeg',
      width: measured?.width ?? width,
      height: measured?.height ?? height,
      bytes: buffer.length,
      fullPage,
      cropped,
    };
  }

  async diagnostics(options: Partial<DiagnosticsOptions> = {}): Promise<DiagnosticReport> {
    const opts: DiagnosticsOptions = { minFontPx: 12, checkTargets: this.#viewport.mobile, maxPerKind: 20, ...options };
    const result = (await this.#page.evaluate(`(${DIAGNOSTICS_SCRIPT})(${JSON.stringify(opts)})`)) as Omit<DiagnosticReport, 'url' | 'viewport'> & {
      viewport: { width: number; height: number };
    };
    const findings = [...result.findings];
    const counts = { ...result.counts };
    // Runtime problems come from the session log, not the DOM. Browser events
    // arrive in no fixed order, so they are sorted: the same page gives the same report.
    const runtime = this.#log.map(runtimeFinding).filter((f): f is Finding => f !== undefined).sort(compareRuntimeFindings);
    for (const finding of runtime) {
      counts[finding.kind] = (counts[finding.kind] ?? 0) + 1;
      if (counts[finding.kind]! <= opts.maxPerKind) findings.push(finding);
    }
    return {
      url: this.#page.url(),
      viewport: { name: this.#viewport.name, width: result.viewport.width, height: result.viewport.height },
      document: result.document,
      findings,
      counts,
      textElements: result.textElements,
      contrastUnmeasured: result.contrastUnmeasured,
    };
  }

  async layout(selector?: string): Promise<Record<string, unknown>> {
    const result = (await this.#page.evaluate(`(${LAYOUT_SCRIPT})(${JSON.stringify({ selector: selector ?? null })})`)) as Record<string, unknown>;
    if (typeof result.error === 'string') throw new ZestError('invalid_request', result.error);
    return result;
  }

  async inspect(selector: string, limit = 10): Promise<{ total: number; elements: Array<Record<string, unknown>> }> {
    const result = (await this.#page.evaluate(`(${INSPECT_SCRIPT})(${JSON.stringify({ selector, limit })})`)) as {
      total: number;
      elements: Array<Record<string, unknown>>;
      error?: string;
    };
    if (result.error) throw new ZestError('invalid_request', result.error);
    return result;
  }

  /** The accessibility tree as Playwright's ARIA snapshot (YAML). */
  async ariaSnapshot(selector = 'body'): Promise<string> {
    return this.#page.locator(selector).first().ariaSnapshot({ timeout: 10_000 });
  }

  /** Evaluates a JavaScript expression in the page and returns its JSON-serializable value. */
  async evaluate(expression: string): Promise<unknown> {
    try {
      return await this.#page.evaluate(expression);
    } catch (error) {
      throw new ZestError('tool_failed', `The script threw: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    }
  }

  async close(): Promise<void> {
    await this.#context.close().catch(() => undefined);
  }
}

/** Console errors, uncaught exceptions and failed requests as findings; other log entries are not defects. */
export function runtimeFinding(entry: ConsoleEntry): Finding | undefined {
  const base = { selector: null, rect: null, message: entry.text, details: entry.url ? { url: entry.url } : {} };
  if (entry.kind === 'console') {
    // Chromium logs every failed subresource to the console too; the network entry already covers it.
    if (entry.level !== 'error' || entry.text.startsWith('Failed to load resource')) return undefined;
    return { ...base, kind: 'console-error', severity: 'error' };
  }
  if (entry.kind === 'pageerror') return { ...base, kind: 'page-error', severity: 'error' };
  return { ...base, kind: 'failed-request', severity: entry.kind === 'requestfailed' || entry.level === 'error' ? 'error' : 'warning' };
}

const RUNTIME_ORDER = ['page-error', 'console-error', 'failed-request'];

/** A fixed order for runtime findings: by kind, then message, then URL. */
export function compareRuntimeFindings(a: Finding, b: Finding): number {
  const byKind = RUNTIME_ORDER.indexOf(a.kind) - RUNTIME_ORDER.indexOf(b.kind);
  if (byKind !== 0) return byKind;
  const key = (f: Finding): string => `${f.message}\u0000${String((f.details as { url?: unknown }).url ?? '')}`;
  const [x, y] = [key(a), key(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface BrowserManagerOptions {
  ctx: PlatformContext;
  executablePath?: string;
  headless?: boolean;
  navigationTimeoutMs?: number;
}

/**
 * The last lines the browser printed before it exited, from Playwright's
 * launch error: they usually say why it would not start.
 */
export function browserOutput(message: string, lines = 4): string {
  const out: string[] = [];
  for (const line of message.split('\n')) {
    const m = /^\[pid=\d+\](?!\[out\])(?:\[err\])?\s?(.*)$/.exec(line.trim());
    const text = m?.[1]?.trim();
    if (text) out.push(text.length > 300 ? `${text.slice(0, 300)}…` : text);
  }
  return out.slice(-lines).join(' | ');
}

/** Launches the browser on first use and owns the current render session. */
export class BrowserManager {
  readonly #options: BrowserManagerOptions;
  #browser: Promise<{ browser: Browser; resolved: ResolvedBrowser }> | undefined;
  #session: RenderSession | undefined;

  constructor(options: BrowserManagerOptions) {
    this.#options = options;
  }

  async browser(): Promise<{ browser: Browser; resolved: ResolvedBrowser }> {
    this.#browser ??= (async () => {
      const resolved = await resolveBrowser({ ctx: this.#options.ctx, ...(this.#options.executablePath ? { configured: this.#options.executablePath } : {}) });
      const { chromium } = await loadPlaywright();
      try {
        const browser = await chromium.launch({ executablePath: resolved.executablePath, headless: this.#options.headless ?? true });
        return { browser, resolved };
      } catch (error) {
        const message = (error as Error).message;
        const output = browserOutput(message);
        throw new ZestError('browser_unavailable', `Could not start the browser at ${resolved.executablePath}: ${message.split('\n')[0]}${output ? `\nBrowser output: ${output}` : ''}`, {
          cause: error,
          hint: 'Set renderer.executablePath to a working Chrome, Edge or Chromium, or run `npx playwright install chromium`.',
        });
      }
    })();
    try {
      return await this.#browser;
    } catch (error) {
      this.#browser = undefined;
      throw error;
    }
  }

  /** A fresh session at the viewport (closing the previous one). */
  async open(viewport: NamedViewport): Promise<RenderSession> {
    const { browser } = await this.browser();
    await this.#session?.close();
    this.#session = await RenderSession.create(browser, viewport, this.#options.navigationTimeoutMs ?? 30_000);
    return this.#session;
  }

  /** The current session, opening one at `fallback` if none exists. */
  async current(fallback: NamedViewport): Promise<RenderSession> {
    return this.#session ?? this.open(fallback);
  }

  async resize(viewport: NamedViewport): Promise<RenderSession> {
    this.#session = this.#session ? await this.#session.resize(viewport) : await this.open(viewport);
    return this.#session;
  }

  get hasSession(): boolean {
    return this.#session !== undefined;
  }

  async close(): Promise<void> {
    await this.#session?.close();
    this.#session = undefined;
    const pending = this.#browser;
    this.#browser = undefined;
    if (pending) await (await pending.catch(() => undefined))?.browser.close().catch(() => undefined);
  }
}
