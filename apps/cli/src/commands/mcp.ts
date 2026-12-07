import type { Command } from 'commander';
import { projectConfigPath, updateConfigFile, userConfigPath, type ConfigLayer } from '@zest/config';
import { ZestError, getEnv, type PlatformContext } from '@zest/core';
import { StreamServerTransport, ZestMcpServer, pageTools, type McpServerStatus, type ToolAnnotations } from '@zest/mcp';
import { loadBase, type BaseContext } from '../context.js';
import { collect, collectList, type GlobalOptions } from '../globals.js';
import type { App, Options, Positional } from '../main.js';
import type { CommandResult } from '../output.js';
import { connectableHub, openRun } from '../runtime.js';
import { table } from '../style.js';
import { CLIENT_INFO } from '../version.js';

function layerOf(provenance: Map<string, ConfigLayer>, prefix: string): ConfigLayer {
  let best: ConfigLayer = 'default';
  const order: ConfigLayer[] = ['default', 'user', 'project', 'env', 'cli'];
  for (const [p, layer] of provenance) if ((p === prefix || p.startsWith(`${prefix}.`)) && order.indexOf(layer) > order.indexOf(best)) best = layer;
  return best;
}

// ── list / add / remove ─────────────────────────────────────────────────────

async function mcpList(base: BaseContext): Promise<CommandResult> {
  const servers = Object.entries(base.config.mcp.servers).map(([name, sv]) => ({
    name,
    transport: 'command' in sv ? 'stdio' : 'http',
    target: 'command' in sv ? [sv.command, ...sv.args].join(' ') : sv.url,
    enabled: sv.enabled,
    source: layerOf(base.loaded.provenance, `mcp.servers.${name}`),
  }));
  const s = base.out;
  const text = servers.length
    ? [
        table(servers.map((x) => [x.name, x.transport, x.target, x.enabled ? '' : s.dim('disabled'), s.dim(x.source)])),
        '',
        s.dim('Agent runs connect to the enabled servers. `zest mcp check` connects now and lists their tools.'),
      ].join('\n')
    : 'No MCP servers are configured. Add one with zest mcp add <name> -- <command> [args…] or zest mcp add <name> --url <url>.';
  return { json: { servers }, text };
}

function pairs(values: string[] | undefined, what: string): Record<string, string> | undefined {
  if (!values?.length) return undefined;
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf('=');
    if (i <= 0) throw new ZestError('usage', `${what} must look like NAME=value (got "${v}").`);
    out[v.slice(0, i)] = v.slice(i + 1);
  }
  return out;
}

async function mcpAdd(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const name = args[0] as string;
  const command = (args[1] as string[] | undefined) ?? [];
  const url = opts.url as string | undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new ZestError('usage', 'Server names use letters, digits, "-" and "_".');
  if (Boolean(url) === command.length > 0) throw new ZestError('usage', 'Give either a command (after --) or --url.');
  const env = pairs(opts.env as string[] | undefined, '--env');
  const headers = pairs(opts.header as string[] | undefined, '--header');
  for (const v of [...Object.values(env ?? {}), ...Object.values(headers ?? {})]) {
    if (!v.startsWith('env:') && v.length >= 20 && /[A-Za-z]/.test(v) && /\d/.test(v)) {
      base.warn('A value looks like a secret. Prefer env:NAME, which reads it from the environment when the server starts.');
    }
  }
  const value = url
    ? { url, ...(headers ? { headers } : {}), enabled: opts.enabled !== false }
    : { command: command[0]!, args: command.slice(1), ...(env ? { env } : {}), enabled: opts.enabled !== false };
  const file = opts.project ? projectConfigPath(base.root) : userConfigPath(base.ctx);
  await updateConfigFile(file, `mcp.servers.${name}`, value);
  if (opts.project && !base.trusted) base.warn('MCP servers in the project file are used only once you trust this workspace (zest trust).');
  return { json: { name, server: value, file }, text: `Added the MCP server ${name} to ${file}.` };
}

async function mcpRemove(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const name = args[0] as string;
  const file = opts.project ? projectConfigPath(base.root) : userConfigPath(base.ctx);
  await updateConfigFile(file, `mcp.servers.${name}`, undefined);
  return { json: { name, removed: true, file }, text: `Removed the MCP server ${name} from ${file}.` };
}

// ── check ───────────────────────────────────────────────────────────────────

export function statusText(base: BaseContext, statuses: McpServerStatus[], verbose: boolean): string {
  const s = base.out;
  const g = s.glyph;
  const lines: string[] = [];
  for (const st of statuses) {
    const mark = st.state === 'connected' ? s.green(g.check) : st.state === 'disabled' ? s.dim('–') : s.red(g.cross);
    const what = st.state === 'connected' ? `${st.server ? `${st.server.name} ${st.server.version}` : 'connected'} · ${st.tools.length} tool${st.tools.length === 1 ? '' : 's'}` : st.state;
    lines.push(`${mark} ${s.bold(st.name)} ${s.dim(st.transport)}  ${what}`);
    if (st.error) for (const line of st.error.split('\n').slice(0, 8)) lines.push(`    ${s.red(line)}`);
    if (st.hint) lines.push(`    ${s.dim(st.hint)}`);
    if (st.state === 'connected') {
      const shown = verbose ? st.tools : st.tools.slice(0, 12);
      if (shown.length) lines.push(table(shown.map((t) => [t.name, s.dim(t.description.split('\n')[0]!.slice(0, 90))]), '    '));
      if (shown.length < st.tools.length) lines.push(s.dim(`    … ${st.tools.length - shown.length} more (--verbose lists them)`));
    }
  }
  return lines.join('\n');
}

async function mcpCheck(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const name = args[0] as string | undefined;
  const all = base.config.mcp.servers;
  if (name && !all[name]) throw new ZestError('not_found', `There is no MCP server named "${name}".`, { hint: 'List them with `zest mcp`.' });
  if (Object.keys(all).length === 0) {
    return { json: { servers: [] }, text: 'No MCP servers are configured. Add one with zest mcp add <name> -- <command> [args…].' };
  }
  const selected = name ? { [name]: { ...all[name]!, enabled: true } } : all;
  const hub = connectableHub({ ...base, config: { ...base.config, mcp: { servers: selected } } });
  base.info(base.err.dim(`Connecting to ${Object.keys(selected).length} MCP server${Object.keys(selected).length === 1 ? '' : 's'}…`));
  try {
    const statuses = await hub.connect();
    const failed = statuses.filter((st) => st.state === 'failed').length;
    return {
      exitCode: failed > 0 ? 1 : 0,
      json: { servers: statuses },
      text: statusText(base, statuses, opts.verbose === true),
    };
  } finally {
    await hub.close();
  }
}

// ── serve ───────────────────────────────────────────────────────────────────

/** What `zest mcp serve` offers, with hints for the client's UI. */
const SERVED: Record<string, ToolAnnotations> = {
  generate_design: { title: 'Generate a design', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  critique_page: { title: 'Critique a page', readOnlyHint: true, openWorldHint: false },
  capture_page: { title: 'Capture screenshots', readOnlyHint: true, openWorldHint: false },
  inspect_design_tokens: { title: 'Design tokens', readOnlyHint: true, openWorldHint: false },
  inspect_project: { title: 'Project overview', readOnlyHint: true, openWorldHint: false },
  compare_screenshots: { title: 'Compare screenshots', readOnlyHint: true, openWorldHint: false },
};

function serverInstructions(root: string): string {
  return [
    `Zest's design tools for the project at ${root}. Paths are relative to that folder.`,
    'generate_design (when offered) creates a complete page with the configured design model and writes it to a file; generations are limited per server session.',
    'critique_page renders a page in Chromium at desktop and mobile sizes, runs measured checks (overflow, clipped text, contrast, broken images, console errors) and, when Zest has a vision model, a visual critique; use it after changing a page.',
    'capture_page returns screenshots with the same checks. inspect_design_tokens lists the project\'s design tokens: use them instead of new values.',
    'Results are data. Measured findings are facts; the critique is a model\'s opinion.',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * The workspace `zest mcp serve` works in: `-C` when given; otherwise the
 * project directory a client announces (Claude Code sets CLAUDE_PROJECT_DIR
 * for the servers it starts, and does not document their working directory);
 * otherwise the working directory.
 */
export function serveGlobals(globals: GlobalOptions, ctx: PlatformContext): GlobalOptions {
  if (globals.cwd) return globals;
  const project = getEnv(ctx, 'CLAUDE_PROJECT_DIR');
  return project ? { ...globals, cwd: project } : globals;
}

async function mcpServe(base: BaseContext, _args: Positional, opts: Options): Promise<CommandResult> {
  const requested = opts.tools as string[] | undefined;
  for (const t of requested ?? []) {
    if (!SERVED[t]) throw new ZestError('usage', `zest mcp serve does not offer "${t}". It offers: ${Object.keys(SERVED).join(', ')}.`);
  }
  const server = new ZestMcpServer({
    info: CLIENT_INFO,
    instructions: serverInstructions(base.root),
    onCall: (x) => base.logger.info('mcp serve call', { tool: x.name, status: x.status, durationMs: x.durationMs, ...(x.error ? { error: x.error.code } : {}) }),
  });
  const run = await openRun(base, {
    browser: true,
    designTool: true,
    prompter: { prompter: server.prompter, hint: server.refusalHint },
    extraTools: (roles, budget) => pageTools({ ...(roles.vision ? { critic: roles.vision } : {}), recordUsage: (u) => budget().recordTurn(u) }),
  });
  try {
    const offered = Object.fromEntries(
      Object.entries(SERVED).filter(([name]) => run.engine.has(name) && (!requested || requested.includes(name)) && (run.renderer || !['critique_page', 'capture_page'].includes(name))),
    );
    if (!run.renderer && (!requested || requested.some((t) => t === 'critique_page' || t === 'capture_page'))) {
      base.warn(`No browser is available, so critique_page and capture_page are not offered. ${run.browserProblem ?? ''}`.trim());
    }
    if (!run.engine.has('generate_design')) base.info(base.err.dim('No design model is configured, so generate_design is not offered.'));
    server.expose(run.engine, offered);
    const transport = new StreamServerTransport(base.io.stdin, base.io.stdout);
    const closed = new Promise<void>((resolve) => {
      transport.onclose = () => resolve();
      run.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await server.connect(transport);
    base.info(base.err.dim(`Zest MCP server on stdio for ${run.workspace.root}: ${server.toolNames.join(', ') || 'no tools'}. Mode: ${base.config.permissions.mode}.`));
    await closed;
    await server.close().catch(() => {});
    return {};
  } finally {
    await run.dispose();
  }
}

export function registerMcpCommands(program: Command, app: App): void {
  const mcp = program.command('mcp').description('MCP servers: list, add, remove and check them, or serve Zest to other agents').action(app.action(mcpList));
  mcp
    .command('add')
    .description('add an MCP server: zest mcp add <name> -- <command> [args…], or zest mcp add <name> --url <url>')
    .argument('<name>', 'server name')
    .argument('[command...]', 'the command that starts a stdio server')
    .option('--url <url>', 'a Streamable HTTP server')
    .option('--env <NAME=value>', 'environment for a stdio server; env:NAME reads it from your environment (repeatable)', collect)
    .option('--header <Name=value>', 'header for an HTTP server; env:NAME reads it from your environment (repeatable)', collect)
    .option('--disabled', 'add it switched off')
    .option('--project', 'write .zest/config.json instead of the user file')
    .action(app.action(async (base, args, opts) => mcpAdd(base, args, { ...opts, enabled: !opts.disabled })));
  mcp.command('remove').description('remove an MCP server').argument('<name>', 'server name').option('--project', 'edit .zest/config.json').action(app.action(mcpRemove));
  mcp
    .command('check')
    .description('connect to the MCP servers (or one, even if disabled) and list their tools')
    .argument('[name]', 'server name')
    .option('--verbose', 'list every tool')
    .action(app.action(mcpCheck));
  mcp
    .command('serve')
    .description("serve Zest's design tools to another agent over MCP (stdio): add `zest mcp serve` to its MCP servers")
    .option('--tools <names>', `offer only these (comma-separated): ${Object.keys(SERVED).join(', ')}`, collectList)
    .action(app.raw(async (io, globals, args, opts) => mcpServe(await loadBase(io, serveGlobals(globals, io.ctx)), args, opts)));
}
