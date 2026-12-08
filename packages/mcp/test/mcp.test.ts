import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ElicitRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { currentPlatformContext, isAlive, redactor, resolveShell, sleep } from '@zest/core';
import { PermissionManager, type PermissionMode, type PermissionPolicy, type Prompter } from '@zest/permissions';
import { BrowserManager, PreviewManager, resolveBrowser, type NamedViewport } from '@zest/renderer';
import { ToolEngine, inspectDesignTokensTool, inspectProjectTool, writeFileTool, type AnyTool, type RendererServices, type ToolContext, type ToolExecution } from '@zest/tools';
import { BackupStore, WorkspaceBoundary } from '@zest/workspace';
import {
  McpHub,
  SERVER_NO_PROMPT_HINT,
  ZestMcpServer,
  expandEnvReference,
  fromMcpContent,
  mcpToolName,
  pageTools,
  toMcpContent,
  toolInputSchema,
  type McpClientOptions,
  type McpServerDefinition,
} from '@zest/mcp';

const platform = currentPlatformContext();
const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/mcp-fixture-server.mjs', import.meta.url));
const CLIENT_INFO = { name: 'zest-test', version: '0.0.0' };

let base: string;
let root: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-mcp-')));
  root = path.join(base, 'site');
  await mkdir(path.join(root, 'css'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'site', dependencies: { react: '^19.0.0' } }));
  await writeFile(path.join(root, 'css', 'tokens.css'), ':root { --brand: #84cc16; --space-2: 8px; }');
  await writeFile(
    path.join(root, 'index.html'),
    '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Home</title><link rel="stylesheet" href="css/tokens.css"></head><body style="margin:0;font:16px sans-serif"><h1>Welcome</h1><div style="width:1600px;height:4px"></div></body></html>',
  );
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

function clientOptions(extra: Partial<McpClientOptions> = {}): McpClientOptions {
  return {
    clientInfo: CLIENT_INFO,
    root,
    env: { ...process.env, ZEST_TEST_SECRET_KEY: 'sk-test-should-not-pass-0123456789', ZEST_TEST_VISIBLE: 'visible', ZEST_TEST_TOKEN: 'token-for-the-server-0123456789' },
    scrubEnv: ['ZEST_TEST_SECRET_KEY', 'ZEST_TEST_TOKEN'],
    caseInsensitiveEnv: platform.platform === 'win32',
    connectTimeoutMs: 15_000,
    ...extra,
  };
}

function policy(mode: PermissionMode, allowMcpTools: string[] = []): PermissionPolicy {
  return { mode, allowCommands: [], denyCommands: [], allowDomains: [], allowMcpTools };
}

async function toolContext(renderer?: RendererServices): Promise<ToolContext> {
  return {
    workspace: await WorkspaceBoundary.open(root, { platform: platform.platform, homedir: base }),
    platform,
    shell: resolveShell(platform),
    backups: new BackupStore(path.join(root, '.zest', 'cache'), 'run_mcp'),
    scrubEnv: [],
    ...(renderer ? { renderer } : {}),
  };
}

let n = 0;
const call = (e: ToolEngine, name: string, input: unknown, progress?: (m: string) => void): Promise<ToolExecution> =>
  e.execute({ id: `m${++n}`, name, input }, new AbortController().signal, progress);
const text = (x: ToolExecution): string => x.modelContent.map((p) => (p.type === 'text' ? p.text : `[image ${p.source.kind === 'base64' ? p.source.mediaType : ''}]`)).join('\n');

describe('names, schemas and content', () => {
  it('names external tools mcp__<server>__<tool> with only characters every provider accepts', () => {
    const taken = new Set<string>();
    expect(mcpToolName('figma', 'get.file', taken)).toBe('mcp__figma__get_file');
    taken.add('mcp__figma__get_file');
    expect(mcpToolName('figma', 'get file', taken)).toBe('mcp__figma__get_file_2');
    const long = mcpToolName('server', 'x'.repeat(100), new Set());
    expect(long.length).toBe(64);
    expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('makes every input schema an object schema', () => {
    expect(toolInputSchema(undefined)).toEqual({ type: 'object', properties: {} });
    expect(toolInputSchema({ $schema: 'x', type: 'object', properties: { a: { type: 'string' } }, required: ['a'] })).toEqual({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] });
  });

  it('converts MCP content both ways and describes what a model cannot see', () => {
    const content = fromMcpContent([
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'image', data: 'AAAA', mimeType: 'image/svg+xml' },
      { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
      { type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt' },
      { type: 'resource', resource: { uri: 'mem://x', text: 'inline' } },
      { type: 'resource', resource: { uri: 'mem://y', blob: 'AAAA', mimeType: 'application/pdf' } },
      { type: 'future_kind' },
    ]);
    expect(content[0]).toEqual({ type: 'text', text: 'hello' });
    expect(content[1]).toMatchObject({ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AAAA' } });
    const rest = content.slice(2).map((p) => (p.type === 'text' ? p.text : ''));
    expect(rest[0]).toContain('cannot be shown');
    expect(rest[1]).toContain('Audio');
    expect(rest[2]).toContain('file:///a.txt');
    expect(rest[3]).toContain('inline');
    expect(rest[4]).toContain('Binary resource mem://y');
    expect(rest[5]).toContain('future_kind');
    expect(fromMcpContent([], { ok: true })).toEqual([{ type: 'text', text: '{\n  "ok": true\n}' }]);
    expect(toMcpContent([{ type: 'text', text: 'a' }, { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'B' } }])).toEqual([
      { type: 'text', text: 'a' },
      { type: 'image', data: 'B', mimeType: 'image/png' },
    ]);
  });

  it('expands env: references, registers them as secrets, and names a missing variable without a value', () => {
    expect(expandEnvReference('literal', {}, 'x')).toBe('literal');
    expect(expandEnvReference('env:TOKEN_A', { TOKEN_A: 'value-of-token-a-123456' }, 'x')).toBe('value-of-token-a-123456');
    expect(redactor.redact('got value-of-token-a-123456')).not.toContain('value-of-token-a-123456');
    expect(() => expandEnvReference('env:NOPE_NOT_SET', {}, 'mcp.servers.a.headers.Authorization')).toThrow(/NOPE_NOT_SET/);
  });
});

describe('MCP client over stdio (fixture server process)', () => {
  const servers: Record<string, McpServerDefinition> = {
    fx: { command: process.execPath, args: [FIXTURE], env: { FIXTURE_TOKEN: 'env:ZEST_TEST_TOKEN', FIXTURE_LITERAL: 'plain' } },
  };

  it('connects, lists the tools, and calls them through the permission manager', async () => {
    const hub = new McpHub(servers, clientOptions());
    try {
      const [status] = await hub.connect();
      expect(status).toMatchObject({ name: 'fx', transport: 'stdio', state: 'connected', server: { name: 'zest-fixture', version: '1.2.3' }, instructions: 'Fixture server for tests.' });
      expect(status!.tools.map((t) => t.name)).toEqual([
        'mcp__fx__echo',
        'mcp__fx__env',
        'mcp__fx__image',
        'mcp__fx__fail',
        'mcp__fx__slow',
        'mcp__fx__spawn_child',
        'mcp__fx__add_tool',
        'mcp__fx__dotted_name',
      ]);

      // ask mode, nobody to ask: refused before anything reaches the server.
      const asked: string[] = [];
      const refuse: Prompter = async (p) => (asked.push(p.check.summary), 'deny');
      let engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('ask'), prompter: refuse }));
      const denied = await call(engine, 'mcp__fx__echo', { text: 'hi' });
      expect(denied.status).toBe('denied');
      expect(asked).toEqual(['Call fx/echo (MCP)']);
      expect(engine.specs().find((s) => s.name === 'mcp__fx__echo')?.inputSchema).toEqual({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'] });

      // workspace-auto with an allow rule for this server: no prompt.
      engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('workspace-auto', ['fx/*']), prompter: refuse }));
      const echoed = await call(engine, 'mcp__fx__echo', { text: 'hi' });
      expect(echoed.status).toBe('succeeded');
      expect(text(echoed)).toBe('echo: hi');
      expect(echoed.permissions[0]).toMatchObject({ allowed: true, via: 'policy' });

      const dotted = await call(engine, 'mcp__fx__dotted_name', {});
      expect(text(dotted)).toBe('dotted ran');

      const image = await call(engine, 'mcp__fx__image', {});
      expect(image.modelContent).toMatchObject([{ type: 'text', text: 'one pixel' }, { type: 'image', source: { kind: 'base64', mediaType: 'image/png' } }]);

      const failed = await call(engine, 'mcp__fx__fail', {});
      expect(failed).toMatchObject({ status: 'failed', error: { code: 'tool_failed' } });
      expect(failed.error?.message).toContain('it broke');

      const progress: string[] = [];
      const slow = await call(engine, 'mcp__fx__slow', { ms: 200 }, (m) => progress.push(m));
      expect(text(slow)).toBe('slow done');
      expect(progress).toEqual(['step 1', 'step 2', 'step 3', 'step 4']);
    } finally {
      await hub.close();
    }
  });

  it('passes the environment without credentials, except those the configuration names', async () => {
    const hub = new McpHub(servers, clientOptions());
    try {
      await hub.connect();
      const engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('unrestricted'), prompter: async () => 'deny' }));
      const r = await call(engine, 'mcp__fx__env', { names: ['ZEST_TEST_SECRET_KEY', 'ZEST_TEST_TOKEN', 'ZEST_TEST_VISIBLE', 'FIXTURE_TOKEN', 'FIXTURE_LITERAL'] });
      const seen = JSON.parse(text(r)) as Record<string, string | null>;
      expect(seen.ZEST_TEST_SECRET_KEY).toBeNull();
      expect(seen.ZEST_TEST_TOKEN).toBeNull();
      expect(seen.ZEST_TEST_VISIBLE).toBe('visible');
      expect(seen.FIXTURE_LITERAL).toBe('plain');
      // Passed to the server as configured, but redacted on the way back to the model.
      expect(seen.FIXTURE_TOKEN).not.toBeNull();
      expect(text(r)).not.toContain('token-for-the-server-0123456789');
    } finally {
      await hub.close();
    }
  });

  it('picks up a changed tool list, and stops the whole process tree on close', async () => {
    const hub = new McpHub(servers, clientOptions());
    await hub.connect();
    const connection = hub.connections[0]!;
    let changed = 0;
    connection.onToolsChanged(() => changed++);
    const engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('unrestricted'), prompter: async () => 'deny' }));
    await call(engine, 'mcp__fx__add_tool', {});
    for (let i = 0; i < 100 && changed === 0; i++) await sleep(20);
    expect(changed).toBe(1);
    expect(connection.status.tools.map((t) => t.name)).toContain('mcp__fx__late');
    const late = connection.tools.find((t) => t.name === 'mcp__fx__late')!;
    engine.register(late);
    expect(text(await call(engine, 'mcp__fx__late', {}))).toBe('late tool ran');

    const pid = Number(text(await call(engine, 'mcp__fx__spawn_child', {})));
    expect(isAlive(pid)).toBe(true);
    await hub.close();
    for (let i = 0; i < 100 && isAlive(pid); i++) await sleep(50);
    expect(isAlive(pid)).toBe(false);
    expect(connection.status.state).toBe('closed');
    const after = await call(engine, 'mcp__fx__echo', { text: 'x' });
    expect(after).toMatchObject({ status: 'failed', error: { code: 'tool_failed' } });
  });

  it('reports servers that cannot start, exit early or never answer, without failing the others', async () => {
    const hub = new McpHub(
      {
        missing: { command: 'zest-no-such-command-xyz' },
        exits: { command: process.execPath, args: [FIXTURE, '--exit'] },
        silent: { command: process.execPath, args: [FIXTURE, '--silent'] },
        off: { command: process.execPath, args: [FIXTURE], enabled: false },
        ok: { command: process.execPath, args: [FIXTURE] },
      },
      // Long enough for Node to start and exit on a slow CI machine; only the silent server waits it out.
      clientOptions({ connectTimeoutMs: 6000 }),
    );
    try {
      const statuses = Object.fromEntries((await hub.connect()).map((s) => [s.name, s]));
      expect(statuses.missing).toMatchObject({ state: 'failed' });
      expect(statuses.missing!.error).toContain('zest-no-such-command-xyz');
      expect(statuses.exits).toMatchObject({ state: 'failed' });
      expect(statuses.exits!.error).toContain('missing configuration file');
      expect(statuses.silent).toMatchObject({ state: 'failed' });
      expect(statuses.silent!.error).toMatch(/did not answer in time/);
      expect(statuses.off).toMatchObject({ state: 'disabled', tools: [] });
      expect(statuses.ok).toMatchObject({ state: 'connected' });
      expect(hub.tools().every((t) => t.name.startsWith('mcp__ok__'))).toBe(true);
    } finally {
      await hub.close();
    }
  });
});

// ── Streamable HTTP and the HTTP+SSE fallback, against in-process servers ──

function fixtureServer(): Server {
  const server = new Server({ name: 'http-fixture', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'hello', description: 'Say hello.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }] }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => ({ content: [{ type: 'text', text: `hello ${(r.params.arguments as { name?: string })?.name ?? 'world'}` }] }));
  return server;
}

let http: HttpServer;
let httpUrl: string;
const sse = new Map<string, SSEServerTransport>();

beforeAll(async () => {
  http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/mcp') {
      if (req.headers.authorization !== 'Bearer secret-http-token-0123456789') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      // Stateless: a server and transport per request.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = fixtureServer();
      res.on('close', () => void transport.close().then(() => server.close()));
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    if (url.pathname === '/legacy') {
      // An HTTP+SSE (2024-11-05) server: POST to the endpoint is not Streamable HTTP.
      if (req.method === 'POST') {
        res.writeHead(405).end();
        return;
      }
      const transport = new SSEServerTransport('/legacy/messages', res);
      sse.set(transport.sessionId, transport);
      res.on('close', () => sse.delete(transport.sessionId));
      await fixtureServer().connect(transport);
      return;
    }
    if (url.pathname === '/legacy/messages') {
      const transport = sse.get(url.searchParams.get('sessionId') ?? '');
      if (!transport) {
        res.writeHead(404).end();
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  httpUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

describe('MCP client over HTTP (in-process servers)', () => {
  it('connects with Streamable HTTP and a header taken from the environment', async () => {
    const hub = new McpHub({ web: { url: `${httpUrl}/mcp`, headers: { Authorization: 'env:HTTP_TOKEN' } } }, clientOptions({ env: { HTTP_TOKEN: 'Bearer secret-http-token-0123456789' } }));
    try {
      const [status] = await hub.connect();
      expect(status).toMatchObject({ state: 'connected', transport: 'streamable-http', server: { name: 'http-fixture' } });
      const engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('workspace-auto', ['web/hello']), prompter: async () => 'deny' }));
      expect(text(await call(engine, 'mcp__web__hello', { name: 'zest' }))).toBe('hello zest');
    } finally {
      await hub.close();
    }
  });

  it('explains a refused credential without echoing it', async () => {
    const hub = new McpHub({ web: { url: `${httpUrl}/mcp`, headers: { Authorization: 'Bearer wrong-token-value-0123456789' } } }, clientOptions());
    try {
      const [status] = await hub.connect();
      expect(status).toMatchObject({ state: 'failed' });
      expect(status!.error).toContain('HTTP 401');
      expect(status!.hint).toContain('OAuth');
      expect(JSON.stringify(status)).not.toContain('wrong-token-value');
    } finally {
      await hub.close();
    }
  });

  it('falls back to HTTP+SSE for servers of the 2024-11-05 protocol', async () => {
    const hub = new McpHub({ legacy: { url: `${httpUrl}/legacy` } }, clientOptions());
    try {
      const [status] = await hub.connect();
      expect(status).toMatchObject({ state: 'connected', transport: 'sse' });
      const engine = new ToolEngine(hub.tools(), await toolContext(), new PermissionManager({ policy: policy('unrestricted'), prompter: async () => 'deny' }));
      expect(text(await call(engine, 'mcp__legacy__hello', {}))).toBe('hello world');
    } finally {
      await hub.close();
    }
  });
});

// ── Zest as an MCP server, driven by the SDK's client ──

async function served(options: { mode: PermissionMode; elicit?: (message: string) => { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }; tools?: AnyTool[]; renderer?: RendererServices }) {
  const mcp = new ZestMcpServer({ info: { name: 'zest', version: '0.1.0' }, instructions: 'Zest design tools.' });
  const permissions = new PermissionManager({ policy: policy(options.mode), prompter: mcp.prompter, nonInteractiveHint: mcp.refusalHint });
  const engine = new ToolEngine(options.tools ?? [inspectProjectTool, inspectDesignTokensTool, writeFileTool], await toolContext(options.renderer), permissions);
  mcp.expose(engine, Object.fromEntries(engine.names.map((name) => [name, name === 'write_file' ? { destructiveHint: true } : {}])));
  const client = new Client({ name: 'test-agent', version: '1.0.0' }, options.elicit ? { capabilities: { elicitation: { form: {} } } } : {});
  const prompts: string[] = [];
  if (options.elicit) {
    const elicit = options.elicit;
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      prompts.push(request.params.message);
      return elicit(request.params.message);
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), client.connect(b)]);
  return { mcp, client, prompts, close: async () => (await client.close(), await mcp.close()) };
}

describe('zest as an MCP server', () => {
  it('lists the exposed tools with JSON Schemas and annotations, and runs them', async () => {
    const s = await served({ mode: 'ask' });
    try {
      expect(s.client.getServerVersion()).toMatchObject({ name: 'zest' });
      expect(s.client.getInstructions()).toBe('Zest design tools.');
      const { tools } = await s.client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['inspect_design_tokens', 'inspect_project', 'write_file']);
      const project = tools.find((t) => t.name === 'inspect_project')!;
      expect(project.inputSchema.type).toBe('object');
      expect(project.annotations).toMatchObject({ readOnlyHint: true });
      expect(tools.find((t) => t.name === 'write_file')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

      const result = await s.client.callTool({ name: 'inspect_design_tokens', arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(JSON.stringify(result.content)).toContain('--brand');

      const unknown = await s.client.callTool({ name: 'execute_command', arguments: { command: 'echo hi' } });
      expect(unknown.isError).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('refuses what would need a prompt when the client cannot ask, and says how to allow it', async () => {
    const s = await served({ mode: 'ask' });
    try {
      const result = await s.client.callTool({ name: 'write_file', arguments: { path: 'notes/a.txt', content: 'x' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('--permission-mode workspace-auto');
      expect(SERVER_NO_PROMPT_HINT).toContain('elicitation');
    } finally {
      await s.close();
    }
  });

  it('asks through MCP elicitation when the client supports it', async () => {
    const yes = await served({ mode: 'ask', elicit: () => ({ action: 'accept', content: { decision: 'allow_once' } }) });
    try {
      const result = await yes.client.callTool({ name: 'write_file', arguments: { path: 'notes/b.txt', content: 'from mcp' } });
      expect(result.isError).toBeUndefined();
      expect(yes.prompts).toHaveLength(1);
      expect(yes.prompts[0]).toContain('notes/b.txt');
    } finally {
      await yes.close();
    }
    const no = await served({ mode: 'ask', elicit: () => ({ action: 'decline' }) });
    try {
      const result = await no.client.callTool({ name: 'write_file', arguments: { path: 'notes/c.txt', content: 'x' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).not.toContain('--permission-mode');
    } finally {
      await no.close();
    }
  });
});

let browserPath: string | undefined;
try {
  browserPath = (await resolveBrowser({ ctx: platform })).executablePath;
} catch {
  browserPath = undefined;
}

describe.skipIf(!browserPath)('page tools over MCP (Chromium)', () => {
  const VIEWPORTS: NamedViewport[] = [
    { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
    { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
  ];
  let renderer: RendererServices;
  beforeAll(() => {
    renderer = {
      browser: new BrowserManager({ ctx: platform, executablePath: browserPath! }),
      previews: new PreviewManager(),
      screenshotDir: path.join(root, '.zest', 'screenshots', randomUUID()),
      viewports: VIEWPORTS,
      preview: { startTimeoutMs: 20_000 },
    };
  });
  afterAll(async () => {
    await renderer.previews.stopAll();
    await renderer.browser.close();
  });

  it('captures and critiques a workspace page, with screenshots, measured findings and no critique without a vision model', async () => {
    const s = await served({ mode: 'ask', tools: pageTools(), renderer });
    try {
      const capture = await s.client.callTool({ name: 'capture_page', arguments: { target: 'index.html', viewports: ['mobile'] } });
      expect(capture.isError).toBeUndefined();
      const blocks = capture.content as Array<{ type: string; text?: string; mimeType?: string }>;
      expect(blocks[0]!.text).toContain('horizontal-overflow');
      expect(blocks.filter((b) => b.type === 'image')).toHaveLength(1);

      const critique = await s.client.callTool({ name: 'critique_page', arguments: { target: 'index.html' } });
      expect(critique.isError).toBeUndefined();
      const first = (critique.content as Array<{ type: string; text?: string }>)[0]!.text!;
      expect(first).toMatch(/^FAIL: /);
      expect(first).toContain('horizontal-overflow');
      expect(first).toContain('No visual critique: No vision model is configured');
      expect((critique.content as Array<{ type: string }>).filter((b) => b.type === 'image')).toHaveLength(2);

      const lenient = await s.client.callTool({ name: 'critique_page', arguments: { target: 'index.html', ignore: ['horizontal-overflow'], viewports: ['desktop'] } });
      expect((lenient.content as Array<{ text?: string }>)[0]!.text).toMatch(/^PASS: /);

      const outside = await s.client.callTool({ name: 'capture_page', arguments: { target: '../elsewhere.html' } });
      expect(outside.isError).toBe(true);
      const scheme = await s.client.callTool({ name: 'capture_page', arguments: { target: 'file:///etc/passwd' } });
      expect(scheme.isError).toBe(true);
    } finally {
      await s.close();
    }
  }, 60_000);
});
