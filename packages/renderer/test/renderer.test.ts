import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentPlatformContext, isAlive, resolveShell, sleep } from '@zest/core';
import {
  BrowserManager,
  browserOutput,
  compareRuntimeFindings,
  detectServerUrl,
  resolveBrowser,
  runtimeFinding,
  startDevServer,
  startStaticServer,
  systemBrowserCandidates,
  type ConsoleEntry,
  type NamedViewport,
  type StaticServer,
} from '@zest/renderer';

const ctx = currentPlatformContext();
const desktop: NamedViewport = { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const mobile: NamedViewport = { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('browser resolution (pure)', () => {
  it('lists the standard install locations per OS', () => {
    const win = systemBrowserCandidates({ platform: 'win32', env: { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, homedir: 'C:\\Users\\u' });
    expect(win[0]).toBe('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(win).toContain('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
    const mac = systemBrowserCandidates({ platform: 'darwin', env: {}, homedir: '/Users/u' });
    expect(mac[0]).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(mac).toContain('/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  });

  it('prefers the configured path, then Playwright, then the system, and explains a miss', async () => {
    const none = { platform: 'linux' as const, env: { PATH: '' }, homedir: '/home/u' };
    await expect(resolveBrowser({ ctx: none, configured: '/nope/chrome', exists: () => false })).rejects.toMatchObject({ code: 'browser_unavailable' });
    expect(await resolveBrowser({ ctx: none, configured: '/opt/chrome', exists: (p) => p === '/opt/chrome' })).toEqual({ executablePath: '/opt/chrome', source: 'config' });
    expect(await resolveBrowser({ ctx: none, playwrightPath: async () => '/pw/chrome', exists: (p) => p === '/pw/chrome' })).toMatchObject({ source: 'playwright' });
    expect(await resolveBrowser({ ctx: none, playwrightPath: async () => undefined, exists: (p) => p === '/snap/bin/chromium' })).toMatchObject({ source: 'system' });
    await expect(resolveBrowser({ ctx: none, playwrightPath: async () => undefined, exists: () => false })).rejects.toMatchObject({
      code: 'browser_unavailable',
      hint: expect.stringContaining('npx playwright install chromium'),
    });
  });

  it('orders runtime findings the same way whatever order the browser events arrive in', () => {
    const entries: ConsoleEntry[] = [
      { kind: 'requestfailed', level: 'error', text: 'net::ERR_FAILED', url: 'http://127.0.0.1/b.png', at: 1 },
      { kind: 'console', level: 'error', text: 'boom from the page', at: 2 },
      { kind: 'requestfailed', level: 'error', text: 'net::ERR_FAILED', url: 'http://127.0.0.1/a.png', at: 3 },
      { kind: 'pageerror', level: 'error', text: 'TypeError: x', at: 4 },
      { kind: 'console', level: 'warning', text: 'not a defect', at: 5 },
    ];
    const order = (list: ConsoleEntry[]): string[] =>
      list
        .map((e) => runtimeFinding(e))
        .filter((f) => f !== undefined)
        .sort(compareRuntimeFindings)
        .map((f) => `${f.kind} ${f.message} ${String(f.details.url ?? '')}`.trim());
    const expected = ['page-error TypeError: x', 'console-error boom from the page', 'failed-request net::ERR_FAILED http://127.0.0.1/a.png', 'failed-request net::ERR_FAILED http://127.0.0.1/b.png'];
    expect(order(entries)).toEqual(expected);
    expect(order([...entries].reverse())).toEqual(expected);
  });

  it('detects dev-server URLs in colored output', () => {
    expect(detectServerUrl('\u001b[32m  ➜  Local:   \u001b[1mhttp://localhost:\u001b[22m5173/\u001b[39m')).toBe('http://localhost:5173/');
    expect(detectServerUrl('ready - started server on 0.0.0.0:3000, url: http://0.0.0.0:3000')).toBe('http://127.0.0.1:3000');
    expect(detectServerUrl('   - Local:        http://localhost:3000.')).toBe('http://localhost:3000');
    expect(detectServerUrl('compiling…')).toBeUndefined();
  });
});

let browserPath: string | undefined;
try {
  browserPath = (await resolveBrowser({ ctx })).executablePath;
} catch {
  browserPath = undefined;
}

describe.skipIf(!browserPath)('rendering with Chromium', () => {
  let dir: string;
  let server: StaticServer;
  let browser: BrowserManager;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'zest-render-'));
    await writeFile(
      path.join(dir, 'clean.html'),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Clean</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1d1f1a;background:#fff}main{max-width:720px;margin:0 auto;padding:32px 24px}
input{font:inherit;min-height:44px;box-sizing:border-box;padding:8px}a,button{font:inherit;display:inline-block;min-width:44px;min-height:44px;padding:10px 16px}img{max-width:100%;height:auto}</style></head>
<body><main><h1>A clean page</h1><p>Readable text with enough contrast.</p><img src="${PNG_1PX}" alt="Pixel" width="40" height="40">
<label>Email <input type="email" name="email"></label><button type="submit">Subscribe</button><a href="/next">Next page</a></main></body></html>`,
    );
    await writeFile(
      path.join(dir, 'defects.html'),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Defects</title>
<style>body{margin:0;font:16px system-ui,sans-serif;background:#fff;color:#111}.wide{width:2000px;height:10px;background:#eee}
.clip{width:80px;white-space:nowrap;overflow:hidden}.faint{color:#c8c8c8}.tiny{font-size:9px}</style></head>
<body><div class="wide"></div><p class="clip">This sentence is far too long for its box</p><p class="faint">Low contrast copy</p>
<img src="/missing.png" alt="Missing picture"><img src="${PNG_1PX}"><input type="text"><button></button><p class="tiny">Fine print</p>
<script>console.error('boom from the page')</script></body></html>`,
    );
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'sub', 'index.html'), '<!doctype html><title>Sub</title><p>Index</p>');
    server = await startStaticServer(dir);
    browser = new BrowserManager({ ctx, ...(browserPath ? { executablePath: browserPath } : {}) });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves files under the root only', async () => {
    expect((await fetch(`${server.url}sub/`)).status).toBe(200);
    expect((await fetch(`${server.url}..%2f..%2fetc%2fpasswd`)).status).toBe(404);
    expect((await fetch(`${server.url}%2e%2e/%2e%2e/etc/passwd`)).status).toBe(404);
    expect((await fetch(server.url, { method: 'POST' })).status).toBe(405);
    await writeFile(path.join(dir, '.env'), 'SECRET=1');
    expect((await fetch(`${server.url}.env`)).status).toBe(404);
    // A request for another host name (DNS rebinding) is refused.
    const port = new URL(server.url).port;
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/clean.html', headers: { host: `attacker.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(rebound).toBe(421);
  });

  it('reports no findings for a clean page, at desktop and mobile sizes', async () => {
    for (const vp of [desktop, mobile]) {
      const session = await browser.open(vp);
      const nav = await session.navigate(`${server.url}clean.html`);
      expect(nav).toMatchObject({ status: 200, title: 'Clean' });
      const report = await session.diagnostics();
      expect(report.findings, `${vp.name}: ${JSON.stringify(report.findings, null, 1)}`).toEqual([]);
      expect(report.viewport).toMatchObject({ name: vp.name, width: vp.width });
    }
  }, 60_000);

  it('detects each seeded defect', async () => {
    const session = await browser.open(mobile);
    await session.navigate(`${server.url}defects.html`);
    const report = await session.diagnostics();
    const kinds = new Set(report.findings.map((f) => f.kind));
    for (const kind of ['horizontal-overflow', 'clipped-text', 'low-contrast', 'broken-image', 'missing-alt', 'unlabeled-control', 'small-text', 'console-error', 'failed-request', 'small-target']) {
      expect(kinds, `missing ${kind}: ${[...kinds].join(', ')}`).toContain(kind);
    }
    const overflow = report.findings.find((f) => f.kind === 'horizontal-overflow')!;
    expect(overflow).toMatchObject({ severity: 'error', selector: 'body > div.wide', details: { documentWidth: 2000, viewportWidth: 390 } });
    const contrast = report.findings.find((f) => f.kind === 'low-contrast')!;
    expect(contrast.details).toMatchObject({ foreground: '#c8c8c8', background: '#ffffff', required: 4.5 });
    expect(report.findings.find((f) => f.kind === 'missing-alt')!.details.src).toMatch(/^data:image\/png/);
    expect(report.findings.filter((f) => f.kind === 'unlabeled-control')).toHaveLength(2);
    expect(report.findings.find((f) => f.kind === 'console-error')!.message).toBe('boom from the page');
    // Deterministic: the same page gives the same report.
    await session.navigate(`${server.url}defects.html`);
    const again = await session.diagnostics();
    expect(again.findings.map((f) => [f.kind, f.selector])).toEqual(report.findings.map((f) => [f.kind, f.selector]));
  }, 60_000);

  it('captures screenshots, inspects elements, measures layout and reads the accessibility tree', async () => {
    const session = await browser.open(desktop);
    await session.navigate(`${server.url}clean.html`);
    const shot = await session.screenshot({ file: path.join(dir, 'shots', 'clean.png'), fullPage: false });
    expect(shot).toMatchObject({ width: 1440, height: 900, fullPage: false, cropped: false, mediaType: 'image/png' });
    expect(shot.bytes).toBeGreaterThan(1000);
    expect((await readFile(path.join(dir, 'shots', 'clean.png'))).length).toBe(shot.bytes);
    const inspected = await session.inspect('button');
    const element = await session.screenshot({ selector: 'button' });
    expect(element.path).toBeNull();
    // Element captures cover partially covered pixels at fractional edges.
    expect(Math.abs(element.height - (inspected.elements[0]!.rect as { height: number }).height)).toBeLessThanOrEqual(1);
    await expect(session.screenshot({ selector: '#nothing-here' })).rejects.toMatchObject({ code: 'not_found' });
    expect(inspected.elements[0]).toMatchObject({ tag: 'button', text: 'Subscribe', styles: { 'font-size': '16px' } });
    await expect(session.inspect('][')).rejects.toMatchObject({ code: 'invalid_request' });
    const layout = (await session.layout()) as { outline: Array<{ tag: string; text?: string }>; typeScale: Array<{ value: string }> };
    expect(layout.outline).toContainEqual(expect.objectContaining({ tag: 'h1', text: 'A clean page' }));
    expect(layout.typeScale.length).toBeGreaterThan(0);
    expect(await session.ariaSnapshot()).toContain('heading "A clean page"');
    expect(await session.evaluate('document.title')).toBe('Clean');
    await expect(session.evaluate('(() => { throw new Error("nope") })()')).rejects.toMatchObject({ code: 'tool_failed' });
  }, 60_000);

  it('cuts very long pages at the image size limit', async () => {
    await writeFile(path.join(dir, 'long.html'), '<!doctype html><meta name="viewport" content="width=device-width"><title>Long</title><body style="margin:0"><div style="height:9000px;background:#eee"></div>');
    const session = await browser.open(mobile);
    await session.navigate(`${server.url}long.html`);
    const shot = await session.screenshot();
    expect(shot).toMatchObject({ fullPage: true, cropped: true, width: 780, height: 7680 });
  }, 60_000);

  it('resizes, reopening the page when the device type changes', async () => {
    await browser.open(desktop);
    const s1 = await browser.resize({ ...desktop, name: 'narrow', width: 800 });
    await s1.navigate(`${server.url}clean.html`);
    const s2 = await browser.resize(mobile);
    expect(s2.url).toBe(`${server.url}clean.html`);
    expect((await s2.evaluate('innerWidth')) as number).toBe(390);
  }, 60_000);
});

describe('dev-server runner', () => {
  it('starts a server, detects its URL, and stops the whole process tree', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'zest-dev-'));
    // A parent that spawns the real server as a child, like `npm run dev` does.
    await writeFile(
      path.join(dir, 'server.mjs'),
      `import http from 'node:http';
const s = http.createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', () => console.log('  Local: http://localhost:' + s.address().port + '/'));`,
    );
    await writeFile(path.join(dir, 'parent.mjs'), `import { spawn } from 'node:child_process'; const c = spawn(process.execPath, ['server.mjs'], { stdio: 'inherit' }); console.log('child ' + c.pid);`);
    let childPid = 0;
    const dev = await startDevServer({
      command: 'node parent.mjs',
      cwd: dir,
      env: process.env,
      shell: resolveShell(ctx),
      startTimeoutMs: 20_000,
      onOutput: (chunk) => {
        const m = /child (\d+)/.exec(chunk);
        if (m) childPid = Number(m[1]);
      },
    });
    try {
      expect(dev.url).toMatch(/^http:\/\/localhost:\d+\/$/);
      expect(await (await fetch(dev.url)).text()).toBe('ok');
      expect(childPid).toBeGreaterThan(0);
    } finally {
      await dev.stop();
    }
    for (let i = 0; i < 40 && isAlive(childPid); i++) await sleep(50);
    expect(isAlive(childPid)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it('reports a command that exits before serving, with its output', async () => {
    await expect(
      startDevServer({ command: 'node -e "console.error(\'port in use\'); process.exit(1)"', cwd: tmpdir(), env: process.env, shell: resolveShell(ctx), startTimeoutMs: 10_000 }),
    ).rejects.toMatchObject({ code: 'tool_failed', hint: expect.stringContaining('port in use') });
  }, 20_000);
});

describe('browser launch errors', () => {
  it('keeps the last lines the browser printed, not its normal output', () => {
    const message = [
      'browserType.launch: Target page, context or browser has been closed',
      'Browser logs:',
      '',
      '<launching> C:\\chrome.exe --headless',
      '<launched> pid=812',
      '[pid=812][out] DevTools listening',
      '[pid=812][err] [0101/000000.000:ERROR:main.cc(10)] Cannot create the profile directory',
      '[pid=812] <process did exit: exitCode=21, signal=null>',
      'Call log:',
      '  - <launching> C:\\chrome.exe',
    ].join('\n');
    expect(browserOutput(message)).toBe('[0101/000000.000:ERROR:main.cc(10)] Cannot create the profile directory | <process did exit: exitCode=21, signal=null>');
    expect(browserOutput('browserType.launch: failed')).toBe('');
  });
});
