import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentPlatformContext, isAlive, resolveShell, sleep } from '@zest/core';
import { PermissionManager, type PermissionMode, type Prompter, type UserAnswer } from '@zest/permissions';
import { BrowserManager, PreviewManager, resolveBrowser, type NamedViewport } from '@zest/renderer';
import { BackupStore, WorkspaceBoundary } from '@zest/workspace';
import { ToolEngine, browserTools, inputJsonSchema, workspaceTools, type RendererServices, type ToolExecution } from '@zest/tools';

const platform = currentPlatformContext();
const VIEWPORTS: NamedViewport[] = [
  { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
];

let base: string;
let root: string;
let asked: string[];
let answer: UserAnswer;
let services: RendererServices | undefined;

async function engine(mode: PermissionMode, withRenderer = true): Promise<ToolEngine> {
  const workspace = await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base });
  const prompter: Prompter = async (p) => {
    asked.push(p.check.summary);
    return answer;
  };
  return new ToolEngine(
    [...workspaceTools(), ...browserTools()],
    {
      workspace,
      platform,
      shell: resolveShell(platform),
      backups: new BackupStore(path.join(root, '.zest', 'cache'), 'run_test'),
      scrubEnv: [],
      ...(withRenderer && services ? { renderer: services } : {}),
    },
    new PermissionManager({ policy: { mode, allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools: [] }, prompter }),
    { maxModelChars: 100_000 },
  );
}

let n = 0;
const call = (e: ToolEngine, name: string, input: unknown): Promise<ToolExecution> => e.execute({ id: `b${++n}`, name, input }, new AbortController().signal);
const out = <T>(x: ToolExecution): T => {
  expect(x.status, JSON.stringify(x.error ?? x.modelContent)).toBe('succeeded');
  return x.output as T;
};

let browserPath: string | undefined;
try {
  browserPath = (await resolveBrowser({ ctx: platform })).executablePath;
} catch {
  browserPath = undefined;
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-btools-')));
  root = path.join(base, 'site');
  await mkdir(path.join(root, 'css'), { recursive: true });
  await writeFile(path.join(root, 'css', 'site.css'), 'body{margin:0;font:16px/1.5 sans-serif;color:#222}h1{font-size:40px}.wide{width:1600px;height:4px}');
  await writeFile(
    path.join(root, 'index.html'),
    `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Home</title><link rel="stylesheet" href="css/site.css"></head>
<body><h1>Welcome</h1><p id="note">Hello</p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==" width="10" height="10"><div class="wide"></div>
<script>console.error('home failed to hydrate')</script></body></html>`,
  );
  await writeFile(path.join(root, '.env'), 'SECRET=1');
  asked = [];
  answer = 'deny';
  if (browserPath) {
    services = {
      browser: new BrowserManager({ ctx: platform, executablePath: browserPath }),
      previews: new PreviewManager(),
      screenshotDir: path.join(root, '.zest', 'screenshots', 'run_test'),
      viewports: VIEWPORTS,
      preview: { startTimeoutMs: 20_000 },
    };
  }
});

afterAll(async () => {
  await services?.previews.stopAll();
  await services?.browser.close();
  await rm(base, { recursive: true, force: true });
});

describe('browser tools without a browser', () => {
  it('export valid JSON Schemas', () => {
    for (const tool of browserTools()) {
      const schema = inputJsonSchema(tool.input);
      expect(schema.type, tool.name).toBe('object');
    }
  });

  it('explain that the browser is unavailable', async () => {
    const e = await engine('ask', false);
    const r = await call(e, 'browser_navigate', { target: 'index.html' });
    expect(r).toMatchObject({ status: 'failed', error: { code: 'browser_unavailable' } });
  });
});

describe.skipIf(!browserPath)('browser tools with Chromium', () => {
  it('previews workspace files and opens them without asking, but asks for remote sites', async () => {
    const e = await engine('ask');
    asked = [];
    const started = out<{ id: string; kind: string; url: string; reused: boolean }>(await call(e, 'start_preview', {}));
    expect(started).toMatchObject({ kind: 'static', reused: false });
    expect(out<{ reused: boolean }>(await call(e, 'start_preview', {})).reused).toBe(true);
    expect((await fetch(`${started.url}.env`)).status).toBe(404);

    const nav = out<{ status: number; title: string; errors: number; viewport: { name: string } }>(await call(e, 'browser_navigate', { target: 'index.html' }));
    expect(nav).toMatchObject({ status: 200, title: 'Home', errors: 1, viewport: { name: 'desktop' } });
    out(await call(e, 'browser_navigate', { target: `${started.id}/index.html` }));
    expect(asked).toEqual([]);

    const remote = await call(e, 'browser_navigate', { target: 'https://example.com/' });
    expect(remote.status).toBe('denied');
    expect(asked).toEqual(['Open https://example.com/ in the browser']);
    // The workspace file is still open.
    expect(out<{ url: string }>(await call(e, 'browser_inspect', { selector: 'h1' })).url).toMatch(/index\.html$/);
  }, 60_000);

  it('captures screenshots at several viewports and returns to the current one', async () => {
    const e = await engine('ask');
    out(await call(e, 'browser_navigate', { target: 'index.html', viewport: 'desktop' }));
    const r = await call(e, 'browser_screenshot', { viewports: ['desktop', 'mobile'], fullPage: false, name: 'home' });
    const o = out<{ shots: Array<{ viewport: string; path: string; width: number; height: number }> }>(r);
    expect(o.shots.map((s) => [s.viewport, s.path, s.width, s.height])).toEqual([
      ['desktop', '.zest/screenshots/run_test/home-desktop.png', 1280, 800],
      ['mobile', '.zest/screenshots/run_test/home-mobile.png', 780, 1688],
    ]);
    for (const s of o.shots) expect(existsSync(path.join(root, s.path))).toBe(true);
    expect(r.modelContent.filter((c) => c.type === 'image')).toHaveLength(2);
    expect(services!.browser.hasSession).toBe(true);
    expect((await services!.browser.current(VIEWPORTS[0]!)).viewport.name).toBe('desktop');
    // A second capture gets a new name.
    const again = out<{ shots: Array<{ path: string }> }>(await call(e, 'browser_screenshot', { fullPage: false, name: 'home' }));
    expect(again.shots[0]!.path).toBe('.zest/screenshots/run_test/home-desktop-2.png');
  }, 60_000);

  it('compares screenshots and finds the changed region', async () => {
    const e = await engine('unrestricted');
    out(await call(e, 'browser_navigate', { target: 'index.html', viewport: 'desktop' }));
    out(await call(e, 'browser_screenshot', { fullPage: false, name: 'before' }));
    out(await call(e, 'browser_evaluate', { expression: `document.querySelector('h1').style.background = '#000'` }));
    out(await call(e, 'browser_screenshot', { fullPage: false, name: 'after' }));
    const cmp = await call(e, 'compare_screenshots', { before: '.zest/screenshots/run_test/before-desktop.png', after: '.zest/screenshots/run_test/after-desktop.png' });
    const o = out<{ differentPixels: number; changedRegion: { x: number; y: number; width: number } | null; diff: string }>(cmp);
    expect(o.differentPixels).toBeGreaterThan(1000);
    expect(o.changedRegion).toMatchObject({ x: 0, width: 1280 });
    expect(existsSync(path.join(root, o.diff))).toBe(true);
    expect(cmp.modelContent.some((c) => c.type === 'image')).toBe(true);
    const same = out<{ differentPixels: number; diff: null }>(
      await call(e, 'compare_screenshots', { before: '.zest/screenshots/run_test/before-desktop.png', after: '.zest/screenshots/run_test/before-desktop.png' }),
    );
    expect(same).toMatchObject({ differentPixels: 0, diff: null });
  }, 60_000);

  it('asks before running page scripts, and read-only mode refuses them', async () => {
    const e = await engine('ask');
    out(await call(e, 'browser_navigate', { target: 'index.html' }));
    asked = [];
    answer = 'deny';
    expect((await call(e, 'browser_evaluate', { expression: 'document.title' })).status).toBe('denied');
    expect(asked[0]).toMatch(/^Run JavaScript in http:\/\/127\.0\.0\.1:\d+\/index\.html: document\.title$/);
    answer = 'allow_once';
    expect(out<{ value: unknown }>(await call(e, 'browser_evaluate', { expression: '(async () => [document.title, 1 + 1])()' })).value).toEqual(['Home', 2]);
    const failing = await call(e, 'browser_evaluate', { expression: 'missingFunction()' });
    expect(failing).toMatchObject({ status: 'failed', error: { code: 'tool_failed' } });

    asked = [];
    const ro = await engine('read-only');
    expect((await call(ro, 'browser_evaluate', { expression: 'document.title' })).status).toBe('denied');
    expect(asked).toEqual([]);
    answer = 'deny';
  }, 60_000);

  it('reads the console, resizes, and runs the layout and accessibility checks', async () => {
    const e = await engine('ask');
    out(await call(e, 'browser_navigate', { target: 'index.html', viewport: 'desktop' }));
    const consoleOut = out<{ entries: Array<{ level: string; text: string }> }>(await call(e, 'browser_console', { levels: ['error'] }));
    expect(consoleOut.entries).toEqual([expect.objectContaining({ level: 'error', text: 'home failed to hydrate' })]);

    expect((await call(e, 'browser_resize', { viewport: 'mobile', width: 300, height: 300 })).status).toBe('invalid');
    expect((await call(e, 'browser_resize', { viewport: 'watch' })).status).toBe('failed');
    const resized = out<{ viewport: { width: number; mobile: boolean }; url: string }>(await call(e, 'browser_resize', { width: 600, height: 700 }));
    expect(resized).toMatchObject({ viewport: { width: 600, mobile: false }, url: expect.stringMatching(/index\.html$/) });

    const layout = out<{ results: Array<{ viewport: string; counts: Record<string, number>; measurements: { outline: unknown[] } | null }> }>(
      await call(e, 'inspect_layout', { viewports: ['mobile', 'desktop'] }),
    );
    expect(layout.results.map((r) => r.viewport)).toEqual(['mobile', 'desktop']);
    for (const res of layout.results) expect(res.counts).toMatchObject({ 'horizontal-overflow': 1, 'console-error': 1 });
    expect(layout.results[0]!.measurements!.outline).toContainEqual(expect.objectContaining({ tag: 'h1', text: 'Welcome' }));
    // Back at the size it had before the check.
    expect((await services!.browser.current(VIEWPORTS[0]!)).viewport.width).toBe(600);

    const a11y = await call(e, 'inspect_accessibility', {});
    const a = out<{ counts: Record<string, number>; tree: string }>(a11y);
    expect(a.counts).toMatchObject({ 'missing-alt': 1, 'missing-lang': 1 });
    expect(a.counts['console-error']).toBeUndefined();
    expect(a.tree).toContain('heading "Welcome"');
  }, 60_000);

  it('starts a dev server after asking, and stops its whole process tree', async () => {
    const app = path.join(root, 'app');
    await mkdir(app, { recursive: true });
    await writeFile(
      path.join(app, 'server.mjs'),
      `import http from 'node:http';
const s = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><title>Dev</title><p>dev</p>'); });
s.listen(0, '127.0.0.1', () => console.log('ready on http://localhost:' + s.address().port + '/ pid ' + process.pid));`,
    );
    await writeFile(path.join(app, 'package.json'), JSON.stringify({ name: 'app', scripts: { dev: 'node server.mjs' } }));
    const e = await engine('ask');
    asked = [];
    answer = 'deny';
    expect((await call(e, 'start_preview', { path: 'app' })).status).toBe('denied');
    expect(asked).toEqual(['Start the dev server `npm run dev` in app']);

    answer = 'allow_once';
    const dev = out<{ id: string; kind: string; url: string; command: string }>(await call(e, 'start_preview', { path: 'app', command: 'node server.mjs' }));
    expect(dev).toMatchObject({ kind: 'dev', command: 'node server.mjs' });
    const pid = services!.previews.get(dev.id)!.pid!;
    expect(out<{ title: string }>(await call(e, 'browser_navigate', { target: dev.id })).title).toBe('Dev');

    expect((await call(e, 'stop_preview', { id: 'preview_99' })).status).toBe('failed');
    expect(out<{ stopped: string[] }>(await call(e, 'stop_preview', { id: dev.id })).stopped).toEqual([dev.id]);
    for (let i = 0; i < 40 && isAlive(pid); i++) await sleep(50);
    expect(isAlive(pid)).toBe(false);
    expect(services!.previews.get(dev.id)).toBeUndefined();
    answer = 'deny';
  }, 60_000);
});
