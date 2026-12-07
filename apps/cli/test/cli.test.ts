import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMISSION_MODES as CONFIG_MODES } from '@zest/config';
import { currentPlatformContext, detectTerminal, type PlatformContext } from '@zest/core';
import { PERMISSION_MODES as POLICY_MODES } from '@zest/permissions';
import { ChatDesignGenerator } from '@zest/providers';
import { serveGlobals } from '../src/commands/mcp.js';
import { SessionStore } from '@zest/sessions';
import { DEFAULT_ORCHESTRATION, cliConfigLayer, hasAnthropicProfile, loadBase, main, parseDuration, resolveRoles, type CliIO } from '../src/index.js';
import { terminalPrompter } from '../src/prompter.js';
import { createReporter } from '../src/reporter.js';
import { createStyle } from '../src/style.js';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamServerTransport } from '@zest/mcp';
import { startChatFixture, type ChatFixture } from '../../../tests/fixtures/chat-fixture-server.js';

const MCP_FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/mcp-fixture-server.mjs', import.meta.url));

const platform = currentPlatformContext().platform;

interface Fake extends CliIO {
  out(): string;
  err(): string;
  interrupt(): void;
}

function fakeIO(cwd: string, env: Record<string, string | undefined>, options: { stdin?: PassThrough; tty?: boolean } = {}): Fake {
  let out = '';
  let err = '';
  const handlers = new Set<() => void>();
  const ctx: PlatformContext = { platform, env, homedir: env.HOME ?? cwd };
  const tty = options.tty ?? false;
  const term = detectTerminal(ctx, { stdoutIsTTY: tty, stdinIsTTY: tty, columns: 120, rows: 40 });
  const stdin = options.stdin ?? new PassThrough();
  if (!options.stdin) stdin.end();
  Object.defineProperty(stdin, 'isTTY', { value: tty });
  return {
    stdout: { write: (s: string) => void (out += s), isTTY: tty },
    stderr: { write: (s: string) => void (err += s), isTTY: tty },
    stdin,
    ctx,
    cwd,
    stdoutTerminal: term,
    stderrTerminal: term,
    onInterrupt(h) {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    forceExit(code) {
      throw new Error(`forceExit ${code}`);
    },
    out: () => out,
    err: () => err,
    interrupt: () => handlers.forEach((h) => h()),
  };
}

let base: string;
let project: string;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-cli-')));
  project = path.join(base, 'project');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await writeFile(path.join(project, 'README.md'), '# Project\n');
  env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), ZEST_HOME: path.join(base, 'zest-home'), ZEST_CREDENTIAL_STORE: 'none', NO_COLOR: '1' };
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const run = async (args: string[], extra: Record<string, string | undefined> = {}, options: { stdin?: PassThrough; tty?: boolean; cwd?: string } = {}) => {
  const io = fakeIO(options.cwd ?? project, { ...env, ...extra }, options);
  const code = await main(args, io);
  return { code, out: io.out(), err: io.err(), io };
};

describe('constants and parsing', () => {
  it('keeps the permission modes of configuration and policy identical', () => {
    expect([...CONFIG_MODES]).toEqual([...POLICY_MODES]);
  });

  it('parses durations and maps flags onto the configuration layer', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('2500')).toBe(2500);
    expect(() => parseDuration('10 minutes')).toThrow();
    expect(cliConfigLayer({ permissionMode: 'workspace-auto', maxRefinements: 0, maxDuration: 60_000, model: 'openai/gpt-x' })).toEqual({
      permissions: { mode: 'workspace-auto' },
      budgets: { maxRefinements: 0, maxDurationMs: 60_000 },
      models: { orchestration: 'openai/gpt-x' },
    });
    expect(cliConfigLayer({ json: true })).toBeUndefined();
  });
});

describe('exit codes and output streams', () => {
  it('prints the version and help on stdout with exit 0', async () => {
    const v = await run(['--version']);
    expect(v).toMatchObject({ code: 0, err: '' });
    expect(v.out.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const h = await run(['design', '--help']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('Usage: zest design');
  });

  it('exits 2 on usage errors, with a JSON error on stdout under --json', async () => {
    const unknown = await run(['desing', 'x']);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toMatch(/unknown command 'desing'/);
    expect(unknown.err).toContain('design');
    expect(unknown.out).toBe('');
    const bad = await run(['--json', 'design', 'x', '--max-refinements', 'many']);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out)).toMatchObject({ error: { code: 'usage' } });
    const choice = await run(['critique', '--fail-on', 'sometimes']);
    expect(choice.code).toBe(2);
  });

  it('maps errors to exit codes by code, never by message', async () => {
    // No model at all: credentials_missing → 4, with every way to connect one.
    const r = await run(['--json', 'design', 'A pricing page', '--pipeline', '--non-interactive']);
    expect(r.code).toBe(4);
    const hint = (JSON.parse(r.out) as { error: { code: string; hint: string } }).error;
    expect(hint).toMatchObject({ code: 'credentials_missing' });
    for (const way of ['ant auth login', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'local']) expect(hint.hint).toContain(way);
    // An explicitly chosen design service without its key names that key.
    const juice = await run(['--json', '--design-model', 'juice/juice-1', 'design', 'A pricing page', '--pipeline', '--non-interactive']);
    expect(juice.code).toBe(4);
    expect(JSON.parse(juice.out)).toMatchObject({ error: { code: 'credentials_missing', hint: expect.stringContaining('JUICE_API_KEY') } });
  });

  it('reports invalid configuration with exit 3', async () => {
    await mkdir(env.ZEST_HOME!, { recursive: true });
    await writeFile(path.join(env.ZEST_HOME!, 'config.json'), JSON.stringify({ budgets: { maxRefinements: -1 } }));
    const r = await run(['config']);
    expect(r.code).toBe(3);
    expect(r.err).toContain('budgets.maxRefinements');
  });
});

describe('model roles', () => {
  it('fills orchestration with Claude Opus 5.5 from an API key, and vision/engineering follow it', async () => {
    const b = await loadBase(fakeIO(project, { ...env, ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000' }), {});
    const roles = await resolveRoles(b);
    expect(roles.orchestration?.model).toBe(DEFAULT_ORCHESTRATION.split('/')[1]);
    expect(roles.status.find((s) => s.role === 'orchestration')).toMatchObject({ resolved: DEFAULT_ORCHESTRATION, credential: 'env:ANTHROPIC_API_KEY' });
    expect(roles.vision).toBe(roles.orchestration);
    expect(roles.engineering).toBe(roles.orchestration);
    // The design role follows it too, through the chat design generator.
    expect(roles.design).toBeInstanceOf(ChatDesignGenerator);
    expect(roles.design?.model).toBe(DEFAULT_ORCHESTRATION.split('/')[1]);
    expect(roles.status.find((s) => s.role === 'design')).toMatchObject({ resolved: DEFAULT_ORCHESTRATION, credential: 'env:ANTHROPIC_API_KEY' });
  });

  it('detects an `ant auth login` profile by its file name only', async () => {
    const dir = path.join(base, 'anthropic');
    await mkdir(path.join(dir, 'credentials'), { recursive: true });
    const ctx = (extra: Record<string, string>): PlatformContext => ({ platform, env: { ...env, ANTHROPIC_CONFIG_DIR: dir, ...extra }, homedir: base });
    expect(await hasAnthropicProfile(ctx({}))).toBe(false);
    await writeFile(path.join(dir, 'credentials', 'default.json'), 'not read by Zest');
    expect(await hasAnthropicProfile(ctx({}))).toBe(true);
    expect(await hasAnthropicProfile(ctx({ ANTHROPIC_PROFILE: 'work' }))).toBe(false);
    const b = await loadBase(fakeIO(project, { ...env, ANTHROPIC_CONFIG_DIR: dir }), {});
    expect((await resolveRoles(b)).status.find((s) => s.role === 'orchestration')).toMatchObject({ credential: 'ant profile' });
  });

  it('leaves orchestration empty without a chat model, explains every option, and uses a design service only as a fallback', async () => {
    const none = await resolveRoles(await loadBase(fakeIO(project, env), {}));
    expect(none.design).toBeUndefined();
    const hint = none.status.find((s) => s.role === 'orchestration')?.hint ?? '';
    for (const way of ['ant auth login', 'ANTHROPIC_API_KEY', 'openai/', 'gemini/', 'ollama/']) expect(hint).toContain(way);
    // A Juice key alone: Juice-1 fills the design role (the pipeline still works), orchestration stays empty.
    const juice = await resolveRoles(await loadBase(fakeIO(project, { ...env, JUICE_API_KEY: 'ms_live_test_key_000000000000' }), {}));
    expect(juice.orchestration).toBeUndefined();
    expect(juice.design?.model).toBe('juice-1');
    // With a chat model as well, the chat model designs; Juice-1 is used only when chosen.
    const both = await resolveRoles(await loadBase(fakeIO(project, { ...env, JUICE_API_KEY: 'ms_live_test_key_000000000000', ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000' }), {}));
    expect(both.design).toBeInstanceOf(ChatDesignGenerator);
    const chosen = await resolveRoles(await loadBase(fakeIO(project, { ...env, JUICE_API_KEY: 'ms_live_test_key_000000000000', ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000' }), { designModel: 'juice/juice-1' }));
    expect(chosen.design?.provider).toBe('juice');
  });

  it('accepts any chat model in the design role, and a local server without a key', async () => {
    const b = await loadBase(fakeIO(project, { ...env, OPENAI_API_KEY: 'sk-test' }), { designModel: 'openai/gpt-x' });
    const roles = await resolveRoles(b);
    expect(roles.design).toBeInstanceOf(ChatDesignGenerator);
    expect(roles.status.find((s) => s.role === 'design')).toMatchObject({ resolved: 'openai/gpt-x', credential: 'env:OPENAI_API_KEY', problem: null });
    const local = await resolveRoles(await loadBase(fakeIO(project, env), { designModel: 'ollama/some-local-model' }));
    expect(local.design).toBeInstanceOf(ChatDesignGenerator);
    expect(local.status.find((s) => s.role === 'design')).toMatchObject({ resolved: 'ollama/some-local-model', credential: 'none (local endpoint)' });
    // `zest models` says a local server needs no key, rather than "no credential".
    const listing = await run(['--model', 'ollama/some-local-model', 'models']);
    expect(listing.code).toBe(0);
    expect(listing.out).toMatch(/ollama\s+openai-compatible\s+http:\/\/localhost:11434\/v1\s+none needed \(local\)/);
    expect(listing.out).toMatch(/design\s+ollama\/some-local-model/);
  });
});

describe('terminal prompter', () => {
  it('asks one question at a time and maps y / a / n', async () => {
    const stdin = new PassThrough();
    const io = fakeIO(project, env, { stdin, tty: false });
    const ask = terminalPrompter(io, createStyle(0, true));
    const check = { tool: 'write_file', effect: 'write' as const, summary: 'Write src/a.css', paths: [{ path: '/w/src/a.css', inside: true }] };
    const first = ask({ check, reason: 'Changes files in the workspace.', grant: { kind: 'write-workspace' } });
    const second = ask({ check: { ...check, effect: 'execute', command: 'npm test', summary: 'Run npm test' }, reason: 'Runs: npm test' });
    stdin.write('maybe\n');
    stdin.write('a\n');
    expect(await first).toBe('allow_session');
    stdin.write('n\n');
    expect(await second).toBe('deny');
    expect(io.err()).toContain('Answer y, a or n.');
    expect(io.err()).toContain('command: npm test');
    const third = ask({ check, reason: 'r' });
    stdin.end();
    expect(await third).toBe('deny');
  });

  it('answers no when the run is cancelled while asking', async () => {
    const stdin = new PassThrough();
    const ask = terminalPrompter(fakeIO(project, env, { stdin }), createStyle(0, false));
    const controller = new AbortController();
    const pending = ask({ check: { tool: 't', effect: 'write', summary: 's' }, reason: 'r' }, controller.signal);
    controller.abort();
    expect(await pending).toBe('deny');
  });
});

describe('reporter', () => {
  it('prints progress lines and keeps the last error code', () => {
    const lines: string[] = [];
    const r = createReporter((l) => lines.push(l), createStyle(0, false), { quiet: false });
    r.emit({ type: 'phase', phase: 'render' });
    r.emit({ type: 'tool_started', callId: 'c1', name: 'read_file', input: { path: 'src/app.tsx' } });
    r.emit({ type: 'tool_finished', callId: 'c1', name: 'read_file', status: 'denied', durationMs: 3, summary: '', output: '', error: { code: 'permission_denied', message: 'Declined' } });
    r.emit({ type: 'error', error: { code: 'rate_limited', message: 'Slow down', hint: 'Wait a minute.' } });
    expect(lines).toEqual(['-> Render', '  + read_file src/app.tsx', '    ! read_file denied: Declined', 'x Slow down\n  Wait a minute.']);
    expect(r.lastErrorCode).toBe('rate_limited');
    const quiet: string[] = [];
    const q = createReporter((l) => quiet.push(l), createStyle(0, false), { quiet: true });
    q.emit({ type: 'phase', phase: 'render' });
    q.emit({ type: 'warning', message: 'careful' });
    expect(quiet).toEqual(['! careful']);
  });
});

describe('config, trust and mcp commands', () => {
  it('sets, explains, gets and unsets settings, and refuses secrets', async () => {
    expect((await run(['config', 'set', 'budgets.maxRefinements', '4'])).code).toBe(0);
    const explain = await run(['--json', 'config', '--explain']);
    const rows = JSON.parse(explain.out).settings as Array<{ path: string; value: unknown; source: string }>;
    expect(rows.find((r) => r.path === 'budgets.maxRefinements')).toEqual({ path: 'budgets.maxRefinements', value: 4, source: 'user' });
    expect(rows.find((r) => r.path === 'budgets.maxIterations')?.source).toBe('default');
    const flag = await run(['--json', '--max-refinements', '1', 'config', 'get', 'budgets.maxRefinements']);
    expect(JSON.parse(flag.out)).toEqual({ key: 'budgets.maxRefinements', value: 1, source: 'cli' });
    const fromEnv = await run(['config', 'get', 'budgets.maxRefinements'], { ZEST_MAX_REFINEMENTS: '2' });
    expect(fromEnv.out.trim()).toBe('2');
    expect((await run(['config', 'set', 'budgets.maxRefinements', '99'])).code).toBe(3);
    const secret = await run(['config', 'set', 'providers.juice.apiKey', 'ms_live_x']);
    expect(secret.code).toBe(2);
    expect(secret.err).toContain('Secrets never go into configuration files');
    expect((await run(['config', 'unset', 'budgets.maxRefinements'])).code).toBe(0);
    expect((await run(['config', 'get', 'budgets.maxRefinements'])).out.trim()).toBe('2');
  });

  it('applies project permissions only once the workspace is trusted', async () => {
    await mkdir(path.join(project, '.zest'), { recursive: true });
    await writeFile(path.join(project, '.zest', 'config.json'), JSON.stringify({ permissions: { mode: 'workspace-auto' } }));
    const before = await run(['config', 'get', 'permissions.mode']);
    expect(before.out.trim()).toBe('ask');
    expect(before.err).toContain('not trusted');
    expect((await run(['trust'])).code).toBe(0);
    expect((await run(['config', 'get', 'permissions.mode'])).out.trim()).toBe('workspace-auto');
    expect((await run(['trust', '--revoke'])).code).toBe(0);
    expect((await run(['config', 'get', 'permissions.mode'])).out.trim()).toBe('ask');
  });

  it('adds, lists and removes MCP servers in the configuration', async () => {
    expect((await run(['mcp', 'add', 'files', '--env', 'TOKEN=env:FILES_TOKEN', '--', 'node', 'server.js', '--port', '0'])).code).toBe(0);
    expect((await run(['mcp', 'add', 'remote', '--url', 'https://mcp.example.test/mcp'])).code).toBe(0);
    const list = JSON.parse((await run(['--json', 'mcp'])).out) as { servers: Array<{ name: string; transport: string; target: string }> };
    expect(list.servers.map((s) => [s.name, s.transport, s.target])).toEqual([
      ['files', 'stdio', 'node server.js --port 0'],
      ['remote', 'http', 'https://mcp.example.test/mcp'],
    ]);
    expect((await run(['mcp', 'add', 'both', '--url', 'https://x.test', '--', 'node'])).code).toBe(2);
    expect((await run(['mcp', 'remove', 'files'])).code).toBe(0);
    expect(JSON.parse((await run(['--json', 'mcp'])).out).servers).toHaveLength(1);
  });

  it('checks MCP servers by connecting to them: tools on success, exit 1 with the reason on failure', async () => {
    expect((await run(['mcp', 'add', 'fx', '--', process.execPath, MCP_FIXTURE])).code).toBe(0);
    const ok = await run(['--json', 'mcp', 'check']);
    expect(ok.code, ok.err).toBe(0);
    const servers = JSON.parse(ok.out).servers as Array<{ name: string; state: string; tools: Array<{ name: string }> }>;
    expect(servers[0]).toMatchObject({ name: 'fx', state: 'connected' });
    expect(servers[0]!.tools.map((t) => t.name)).toContain('mcp__fx__echo');
    const human = await run(['mcp', 'check', 'fx']);
    expect(human.out).toContain('zest-fixture 1.2.3 · 8 tools');
    expect((await run(['mcp', 'add', 'broken', '--disabled', '--', process.execPath, MCP_FIXTURE, '--exit'])).code).toBe(0);
    // Disabled servers are skipped unless named.
    expect((await run(['mcp', 'check'])).code).toBe(0);
    const bad = await run(['mcp', 'check', 'broken']);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('missing configuration file');
    expect((await run(['mcp', 'check', 'nope'])).code).toBe(1);
  });

  it('reports an invalid option value once, with exit code 2', async () => {
    const io = fakeIO(base, { HOME: base, ZEST_HOME: path.join(base, 'zest-home') });
    expect(await main(['mcp', 'serve', '--permission-mode', 'bogus'], io)).toBe(2);
    expect(io.err().match(/argument 'bogus' is invalid/g)).toHaveLength(1);
  });

  it('serves the workspace a client announces when no -C is given (Claude Code sets CLAUDE_PROJECT_DIR)', () => {
    const ctx = (env: Record<string, string>): PlatformContext => ({ platform, env, homedir: base });
    expect(serveGlobals({}, ctx({ CLAUDE_PROJECT_DIR: '/work/site' }))).toEqual({ cwd: '/work/site' });
    expect(serveGlobals({ cwd: '/explicit' }, ctx({ CLAUDE_PROJECT_DIR: '/work/site' }))).toEqual({ cwd: '/explicit' });
    expect(serveGlobals({ json: true }, ctx({}))).toEqual({ json: true });
  });

  it('serves Zest over MCP: lists the design tools and asks the client before writing (or refuses with a hint)', async () => {
    await writeFile(path.join(project, 'tokens.css'), ':root { --brand: #84cc16; }');
    const stdin = new PassThrough();
    const io = fakeIO(project, env, { stdin });
    // The client reads what the server writes to the fake stdout.
    const toClient = new PassThrough();
    const write = io.stdout.write;
    io.stdout.write = (text: string) => {
      write(text);
      toClient.write(text);
    };
    const serving = main(['mcp', 'serve', '--tools', 'inspect_design_tokens,inspect_project'], io);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamServerTransport(toClient, stdin));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['inspect_design_tokens', 'inspect_project']);
    expect(client.getInstructions()).toContain(project);
    const tokens = await client.callTool({ name: 'inspect_design_tokens', arguments: {} });
    expect(JSON.stringify(tokens.content)).toContain('--brand');
    await client.close();
    stdin.end();
    expect(await serving).toBe(0);
    expect(io.err()).toContain('Zest MCP server on stdio');
  });
});

describe('update', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function registry(status: number, body: unknown): Promise<string> {
    server = createServer((req, res) => {
      expect(req.url).toBe('/@z3st-ai%2fcli');
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    return `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/`;
  }

  it('reports a newer version, the current one, or an unpublished package', async () => {
    const newer = await run(['--json', 'update'], { npm_config_registry: await registry(200, { 'dist-tags': { latest: '99.0.0' } }) });
    expect(JSON.parse(newer.out)).toMatchObject({ latest: '99.0.0', updateAvailable: true, published: true });
    server?.close();
    const missing = await run(['update'], { npm_config_registry: await registry(404, { error: 'Not found' }) });
    expect(missing.code).toBe(0);
    expect(missing.out).toContain('is not published');
  });
});

describe('sessions and export', () => {
  it('lists nothing without creating .zest/, and fails export with not_found', async () => {
    const list = await run(['--json', 'sessions']);
    expect(JSON.parse(list.out)).toEqual({ sessions: [] });
    const exp = await run(['export']);
    expect(exp.code).toBe(1);
    expect(exp.err).toContain('no sessions');
    await expect(readFile(path.join(project, '.zest', 'config.json'))).rejects.toThrow();
  });

  it('exports a recorded session as Markdown and JSON, without image data', async () => {
    await mkdir(path.join(project, '.zest', 'sessions'), { recursive: true });
    const store = SessionStore.open(path.join(project, '.zest', 'sessions', 'zest.db'));
    const s = store.createSession({ mode: 'agent', title: 'Tidy the hero', modelConfig: { orchestration: 'x/y' } });
    store.appendMessage(s.id, { role: 'user', content: [{ type: 'text', text: 'Tidy the hero' }, { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AAAA'.repeat(100) } }] });
    store.appendMessage(s.id, { role: 'assistant', content: [{ type: 'text', text: 'Done: tightened the spacing.' }] });
    store.addDecision(s.id, 'Keep the brand color', 'It is a token');
    store.release(s.id);
    store.close();
    const md = await run(['export', s.id.slice(0, 10)]);
    expect(md.code).toBe(0);
    expect(md.out).toContain('# Tidy the hero');
    expect(md.out).toContain('Done: tightened the spacing.');
    expect(md.out).toContain('Keep the brand color: It is a token');
    const json = JSON.parse((await run(['--json', 'export'])).out) as { messages: Array<{ content: unknown }> };
    expect(JSON.stringify(json.messages)).not.toContain('AAAAAAAA');
    const out = path.join(base, 'export.json');
    expect((await run(['export', '--format', 'json', '--out', out])).code).toBe(0);
    expect(JSON.parse(await readFile(out, 'utf8')).session.title).toBe('Tidy the hero');
  });
});

describe('agent mode through the CLI (scripted OpenAI-compatible fixture)', () => {
  let chat: ChatFixture | undefined;
  afterEach(async () => {
    await chat?.close();
    chat = undefined;
  });

  async function configure(turns: Parameters<typeof startChatFixture>[0]['turns']): Promise<void> {
    chat = await startChatFixture({ turns });
    await mkdir(env.ZEST_HOME!, { recursive: true });
    await writeFile(
      path.join(env.ZEST_HOME!, 'config.json'),
      JSON.stringify({
        providers: { local: { type: 'openai-compatible', baseUrl: chat.baseUrl, models: { 'scripted-1': { toolCalling: true, contextWindow: 64_000, maxOutputTokens: 4000 } } } },
        models: { orchestration: 'local/scripted-1', design: 'none' },
      }),
    );
  }

  it('runs a multi-tool request, records the session, and continues it with resume', async () => {
    await configure([
      { text: 'Reading the readme.', calls: [{ name: 'read_file', arguments: { path: 'README.md' } }] },
      { calls: [{ name: 'write_file', arguments: { path: 'src/hero.css', content: '.hero { padding: 32px; }\n' } }] },
      { text: 'Added src/hero.css with the hero spacing.' },
      { text: 'Nothing else to change.' },
    ]);
    const r = await run(['--json', '--non-interactive', '-p', 'workspace-auto', 'design', 'Give the hero more room', '--agent']);
    expect(r.code, r.err).toBe(0);
    const result = JSON.parse(r.out) as Record<string, unknown>;
    expect(result).toMatchObject({ mode: 'agent', status: 'completed', result: 'Added src/hero.css with the hero spacing.', filesChanged: ['src/hero.css'], toolCalls: 2 });
    expect(await readFile(path.join(project, 'src', 'hero.css'), 'utf8')).toContain('32px');
    expect(r.err).toContain('read_file README.md');
    expect(r.err).toContain('Reading the readme.');
    // The system prompt names the environment; the request is the user's text.
    const first = chat!.requests[0] as { messages: Array<{ role: string; content: unknown }> };
    expect(String(first.messages[0]?.content)).toContain('You are Zest');
    const sid = result.sessionId as string;

    const resumed = await run(['--json', '--non-interactive', 'resume', sid.slice(0, 12), 'Anything', 'else?']);
    expect(resumed.code, resumed.err).toBe(0);
    expect(JSON.parse(resumed.out)).toMatchObject({ sessionId: sid, result: 'Nothing else to change.' });
    const fourth = chat!.requests[3] as { messages: Array<{ role: string; content: unknown }> };
    expect(JSON.stringify(fourth.messages)).toContain('Give the hero more room');
    expect(JSON.stringify(fourth.messages.at(-1))).toContain('Anything else?');
    // The stored system prompt is reused byte for byte.
    expect(JSON.stringify(fourth.messages[0])).toBe(JSON.stringify(first.messages[0]));
  });

  it('refuses writes in a non-interactive ask-mode run and tells the model and the user why', async () => {
    await configure([
      { calls: [{ name: 'write_file', arguments: { path: 'x.css', content: 'a{}' } }] },
      { text: 'I could not write the file: permission was refused.' },
    ]);
    const r = await run(['--non-interactive', 'design', 'Write x.css', '--agent']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('I could not write the file: permission was refused.');
    expect(r.err).toContain('write_file denied');
    const toolResult = JSON.stringify(chat!.requests[1]);
    expect(toolResult).toContain('--permission-mode workspace-auto');
    await expect(readFile(path.join(project, 'x.css'))).rejects.toThrow();
  });

  it('offers the tools of configured MCP servers, behind the permission rules', async () => {
    await configure([
      { calls: [{ name: 'mcp__fx__echo', arguments: { text: 'from the model' } }] },
      { text: 'The server said hello.' },
      { calls: [{ name: 'mcp__fx__echo', arguments: { text: 'again' } }] },
      { text: 'Refused.' },
    ]);
    const cfg = JSON.parse(await readFile(path.join(env.ZEST_HOME!, 'config.json'), 'utf8')) as Record<string, unknown>;
    cfg.mcp = { servers: { fx: { command: process.execPath, args: [MCP_FIXTURE] } } };
    cfg.permissions = { allowMcpTools: ['fx/echo'] };
    await writeFile(path.join(env.ZEST_HOME!, 'config.json'), JSON.stringify(cfg));

    const allowed = await run(['--json', '--non-interactive', '-p', 'workspace-auto', 'design', 'Say hello through fx', '--agent']);
    expect(allowed.code, allowed.err).toBe(0);
    expect(JSON.parse(allowed.out)).toMatchObject({ status: 'completed', result: 'The server said hello.' });
    const offered = (chat!.requests[0] as { tools: Array<{ function: { name: string } }> }).tools.map((t) => t.function.name);
    expect(offered).toContain('mcp__fx__echo');
    expect(JSON.stringify(chat!.requests[1])).toContain('echo: from the model');

    // ask mode without a terminal: the external call is refused, never sent.
    const refused = await run(['--non-interactive', 'design', 'Again', '--agent']);
    expect(refused.code).toBe(0);
    expect(refused.err).toContain('mcp__fx__echo denied');
    expect(JSON.stringify(chat!.requests[3])).not.toContain('echo: again');
  });

  it('stops at the iteration budget with exit 6', async () => {
    await configure([
      { calls: [{ name: 'list_directory', arguments: { path: '.' } }] },
      { calls: [{ name: 'list_directory', arguments: { path: '.' } }] },
      { calls: [{ name: 'list_directory', arguments: { path: '.' } }] },
    ]);
    const r = await run(['--json', '--non-interactive', '--max-iterations', '2', 'design', 'Explore', '--agent']);
    expect(r.code).toBe(6);
    expect(JSON.parse(r.out)).toMatchObject({ status: 'budget_exhausted', iterations: 2 });
  });
});
