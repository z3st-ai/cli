/**
 * Runs the built CLI (apps/cli/dist/bin.js) as a child
 * process, the way a user or a CI job does, against the Juice fixture server.
 * The build is brought up to date first (tsc -b is incremental).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ProcessStdioTransport } from '@zest/mcp';
import { resolveBrowser } from '@zest/renderer';
import { currentPlatformContext } from '@zest/core';
import { startJuiceFixture, type JuiceFixture } from '../../../tests/fixtures/juice-fixture-server.js';

const repo = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const bin = path.join(repo, 'apps', 'cli', 'dist', 'bin.js');

let browser = false;
try {
  await resolveBrowser({ ctx: currentPlatformContext() });
  browser = true;
} catch {
  browser = false;
}

let base: string;
let project: string;
let env: NodeJS.ProcessEnv;
let fixture: JuiceFixture;

interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function zest(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: options.cwd ?? project, env: { ...env, ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`zest ${args.join(' ')} timed out\n${stderr}`));
    }, options.timeoutMs ?? 60_000);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(options.input ?? '');
  });
}

beforeAll(async () => {
  // Bring dist/ up to date (incremental; a no-op after `pnpm build`).
  const tsc = path.join(path.dirname(createRequire(path.join(repo, 'package.json')).resolve('typescript/package.json')), 'bin', 'tsc');
  const build = spawnSync(process.execPath, [tsc, '-b', path.join(repo, 'apps', 'cli')], { cwd: repo, encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`build failed:\n${build.stdout}${build.stderr}`);
  expect(existsSync(bin)).toBe(true);

  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-smoke-')));
  project = path.join(base, 'site');
  await mkdir(path.join(project, '.git'), { recursive: true });
  fixture = await startJuiceFixture({ pendingPolls: 0, processingPolls: 1 });
  const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'ComSpec', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'ProgramFiles(x86)', 'SHELL'];
  env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  // Chrome on Windows needs much of the system environment to start, so there
  // the CLI gets all of it but credentials and Zest's own settings.
  if (process.platform === 'win32') {
    const secret = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^ZEST_|^ANTHROPIC_|^OPENAI_|^GEMINI_|^GOOGLE_|^JUICE_/i;
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !secret.test(k)) env[k] = v;
  }
  await mkdir(path.join(base, 'home'), { recursive: true });
  Object.assign(env, {
    HOME: path.join(base, 'home'),
    // Windows keeps the real profile: Chrome's renderer tests start with it.
    ...(process.platform === 'win32' ? {} : { USERPROFILE: path.join(base, 'home') }),
    ZEST_HOME: path.join(base, 'zest-home'),
    ZEST_CREDENTIAL_STORE: 'none',
    NO_COLOR: '1',
    JUICE_API_KEY: fixture.apiKey,
    ZEST_JUICE_BASE_URL: fixture.baseUrl,
  });
}, 120_000);

afterAll(async () => {
  await fixture?.close();
  if (base) await rm(base, { recursive: true, force: true });
});

describe('the built CLI', () => {
  it('prints --version and --help on stdout and exits 0', async () => {
    const v = await zest(['--version']);
    const pkg = JSON.parse(await readFile(path.join(repo, 'apps', 'cli', 'package.json'), 'utf8')) as { version: string; name: string };
    expect(pkg.name).toBe('@z3st-ai/cli');
    expect(v).toMatchObject({ code: 0, stdout: `${pkg.version}\n`, stderr: '' });
    const h = await zest(['--help']);
    expect(h.code).toBe(0);
    for (const c of ['design', 'critique', 'refine', 'preview', 'screenshot', 'tokens', 'export', 'resume', 'sessions', 'models', 'config', 'doctor', 'mcp', 'update']) {
      expect(h.stdout).toMatch(new RegExp(`^  ${c} `, 'm'));
    }
    expect(h.stdout).toContain('Exit codes:');
  });

  it('init creates the workspace layout without overwriting', async () => {
    const r = await zest(['--json', 'init']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { root: string; created: string[] };
    expect(out.root).toBe(project);
    expect(existsSync(path.join(project, 'ZEST.md'))).toBe(true);
    expect(existsSync(path.join(project, '.zest', '.gitignore'))).toBe(true);
    await writeFile(path.join(project, 'ZEST.md'), '# House rules\nUse the brand green.\n');
    const again = JSON.parse((await zest(['--json', 'init'])).stdout) as { created: string[] };
    expect(again.created).toEqual([]);
    expect(await readFile(path.join(project, 'ZEST.md'), 'utf8')).toContain('brand green');
  });

  it('doctor --json reports each check and the credential source, never the key', async () => {
    const r = await zest(['doctor', '--json']);
    const out = JSON.parse(r.stdout) as { ok: boolean; checks: Array<{ id: string; status: string; detail: string }> };
    expect(out.checks.find((c) => c.id === 'node')?.status).toBe('ok');
    expect(out.checks.find((c) => c.id === 'role:design')).toMatchObject({ status: 'ok', detail: 'juice/juice-1 (env:JUICE_API_KEY)' });
    expect(out.checks.find((c) => c.id === 'sessions')?.status).toBe('ok');
    expect(r.code).toBe(out.ok ? 0 : 1);
    expect(r.stdout + r.stderr).not.toContain(fixture.apiKey);
    expect(r.stderr).not.toMatch(/ExperimentalWarning/);
  });

  it('doctor --live verifies the Juice key with a free request and starts no job', async () => {
    const before = fixture.jobs.size;
    const r = await zest(['doctor', '--live', '--json']);
    const out = JSON.parse(r.stdout) as { checks: Array<{ id: string; status: string; detail: string }> };
    expect(out.checks.find((c) => c.id === 'live:juice/juice-1')).toMatchObject({ status: 'ok' });
    if (browser) expect(out.checks.find((c) => c.id === 'browser-launch')?.status).toBe('ok');
    expect(fixture.jobs.size).toBe(before);
    // Starting the browser for the first time on a CI machine can take a while.
  }, 90_000);

  it('config --explain shows where each value comes from', async () => {
    const r = await zest(['--max-refinements', '1', 'config', '--explain'], { env: { ZEST_MAX_ITERATIONS: '7' } });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/budgets\.maxRefinements\s+1\s+command line/);
    expect(r.stdout).toMatch(/budgets\.maxIterations\s+7\s+environment/);
    expect(r.stdout).toMatch(/providers\.juice\.baseUrl\s+"http:\/\/127\.0\.0\.1:\d+\/v1"\s+environment/);
  });

  it.runIf(browser)(
    'design --non-interactive runs the pipeline against the fixture: stdout is pure JSON, progress is on stderr',
    async () => {
      const r = await zest(['--json', 'design', 'A landing page for a family bakery in Lisbon', '--non-interactive', '--output', 'pages/bakery.html'], { timeoutMs: 120_000 });
      expect(r.code, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout) as Record<string, unknown> & { iterations: Array<{ screenshots: Array<{ path: string }> }> };
      expect(out).toMatchObject({ mode: 'pipeline', status: 'completed', result: 'accepted', output: 'pages/bakery.html', generations: 1 });
      expect(await readFile(path.join(project, 'pages', 'bakery.html'), 'utf8')).toContain('Fixture design');
      for (const s of out.iterations[0]!.screenshots) expect(existsSync(path.join(project, s.path))).toBe(true);
      expect(r.stderr).toContain('Generate');
      expect(r.stderr).toContain('Accepted');
      // ZEST.md went into the brief.
      const create = fixture.requests.find((q) => q.method === 'POST' && q.path === '/v1/generations');
      expect(JSON.stringify(create?.body)).toContain('brand green');
    },
    150_000,
  );

  it.runIf(browser)(
    'critique --json on a fixture project exits 10 with the measured findings',
    async () => {
      await mkdir(path.join(project, 'broken'), { recursive: true });
      await writeFile(
        path.join(project, 'broken', 'index.html'),
        '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>B</title><style>body{margin:0;font:16px sans-serif}.wide{width:1600px;height:8px}</style></head><body><h1>Hi</h1><div class="wide"></div></body></html>',
      );
      const r = await zest(['critique', 'broken', '--json', '--viewport', 'mobile']);
      expect(r.code).toBe(10);
      const out = JSON.parse(r.stdout) as { passed: boolean; viewports: Array<{ name: string; findings: Array<{ kind: string }> }>; critiqueSkipped: string };
      expect(out.passed).toBe(false);
      expect(out.viewports[0]!.name).toBe('mobile');
      expect(out.viewports[0]!.findings.map((f) => f.kind)).toContain('horizontal-overflow');
      expect(out.critiqueSkipped).toContain('No vision model');
      const ok = await zest(['critique', 'pages/bakery.html', '--json', '--viewport', 'desktop']);
      expect(ok.code, ok.stdout).toBe(0);
    },
    90_000,
  );

  it.runIf(browser)(
    'sessions lists the run, resume refines it from its last generation, and export writes it',
    async () => {
      const list = JSON.parse((await zest(['sessions', '--json'])).stdout) as { sessions: Array<{ id: string; mode: string; status: string }> };
      const session = list.sessions.find((s) => s.mode === 'pipeline');
      expect(session?.status).toBe('idle');
      const human = await zest(['sessions']);
      expect(human.stdout).toContain(session!.id);

      const generation = [...fixture.jobs.values()].at(-1)!.id;
      const r = await zest(['resume', session!.id, 'Make', 'the', 'heading', 'warmer', '--json', '--non-interactive'], { timeoutMs: 120_000 });
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ sessionId: session!.id, output: 'pages/bakery.html' });
      const creates = fixture.requests.filter((q) => q.method === 'POST' && q.path === '/v1/generations');
      const last = creates.at(-1)!.body as { prompt: string; reference_ids?: string[] };
      expect(last.reference_ids).toEqual([generation]);
      expect(last.prompt).toContain('Make the heading warmer');

      const md = await zest(['export', session!.id]);
      expect(md.stdout).toContain('Requested change: Make the heading warmer');
    },
    150_000,
  );

  // On Windows, child.kill('SIGINT') ends the process at once rather than
  // sending Ctrl+C, so the two SIGINT tests run elsewhere only.
  it.runIf(browser && process.platform !== 'win32')(
    'preview prints the URL first, serves the project, and stops on SIGINT',
    async () => {
      const child = spawn(process.execPath, [bin, 'preview', 'broken', '--json'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const url = await new Promise<string>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (c: Buffer) => {
          buf += c.toString();
          const line = buf.split('\n')[0];
          if (buf.includes('\n') && line) resolve((JSON.parse(line) as { url: string }).url);
        });
        child.on('exit', () => reject(new Error('preview exited early')));
      });
      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('class="wide"');
      const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
      child.kill('SIGINT');
      expect(await exited).toBe(0);
      await expect(fetch(url)).rejects.toThrow();
    },
    60_000,
  );

  it.skipIf(process.platform === 'win32')('Ctrl+C during a generation exits 130 and cancels the job on the server', async () => {
    const slow = await startJuiceFixture({ pendingPolls: 10_000 });
    try {
      const child = spawn(process.execPath, [bin, 'design', 'A slow page', '--non-interactive', '--output', 'slow.html'], {
        cwd: project,
        env: { ...env, ZEST_JUICE_BASE_URL: slow.baseUrl, JUICE_API_KEY: slow.apiKey },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
      const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
      for (let i = 0; i < 200 && slow.jobs.size === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(slow.jobs.size).toBe(1);
      child.kill('SIGINT');
      expect(await exited).toBe(130);
      expect([...slow.jobs.values()][0]!.status).toBe('canceled');
      expect(stderr).toContain('cancelled');
      expect(existsSync(path.join(project, 'slow.html'))).toBe(false);
    } finally {
      await slow.close();
    }
  }, 60_000);

  it.runIf(browser)(
    'mcp serve: another agent lists the design tools, is refused a paid write in ask mode, and gets it in workspace-auto',
    async () => {
      async function connect(args: string[]): Promise<{ client: Client; transport: ProcessStdioTransport }> {
        const transport = new ProcessStdioTransport({ command: process.execPath, args: [bin, ...args, 'mcp', 'serve'], env: env as Record<string, string>, cwd: project });
        const client = new Client({ name: 'smoke-agent', version: '1.0.0' });
        await client.connect(transport);
        return { client, transport };
      }
      const ask = await connect([]);
      try {
        const { tools } = await ask.client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(['capture_page', 'compare_screenshots', 'critique_page', 'generate_design', 'inspect_design_tokens', 'inspect_project']);
        expect(tools.find((t) => t.name === 'generate_design')!.annotations).toMatchObject({ openWorldHint: true, readOnlyHint: false });
        const jobs = fixture.jobs.size;
        const refused = await ask.client.callTool({ name: 'generate_design', arguments: { prompt: 'A contact page', output: 'mcp/contact.html' } });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain('--permission-mode workspace-auto');
        // Refused before anything was paid for.
        expect(fixture.jobs.size).toBe(jobs);
        const critique = await ask.client.callTool({ name: 'critique_page', arguments: { target: 'pages/bakery.html', viewports: ['mobile'] } });
        expect(critique.isError, JSON.stringify(critique.content).slice(0, 400)).toBeUndefined();
        expect((critique.content as Array<{ type: string; text?: string }>)[0]!.text).toMatch(/^(PASS|FAIL): /);
      } finally {
        await ask.client.close();
      }
      expect(ask.transport.pid).toBeUndefined();

      const auto = await connect(['--permission-mode', 'workspace-auto']);
      try {
        const made = await auto.client.callTool({ name: 'generate_design', arguments: { prompt: 'A contact page', output: 'mcp/contact.html' } });
        expect(made.isError, JSON.stringify(made.content)).toBeUndefined();
        expect(await readFile(path.join(project, 'mcp', 'contact.html'), 'utf8')).toContain('Fixture design');
      } finally {
        await auto.client.close();
      }
    },
    120_000,
  );

  it('reports a missing credential with exit 4 and a JSON error', async () => {
    const r = await zest(['--json', 'design', 'Anything', '--non-interactive'], { env: { JUICE_API_KEY: '' } });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: { code: 'credentials_missing' } });
  });
});
