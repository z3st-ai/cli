import { arch } from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { TrustStore, getPath, isPlainObject, projectConfigPath, resolveCredential, updateConfigFile, userConfigPath, type ConfigLayer } from '@zest/config';
import { EXIT_CODES, ZestError, getEnv, pathExists, redactor, resolveShell, toZestError } from '@zest/core';
import { BrowserManager, loadPlaywright, resolveBrowser } from '@zest/renderer';
import { SessionStore } from '@zest/sessions';
import { findWorkspaceRoot, initWorkspace, toPosix, zestLayout } from '@zest/workspace';
import { loadBase, streams, type BaseContext } from '../context.js';
import type { GlobalOptions } from '../globals.js';
import type { CliIO } from '../io.js';
import type { App, Options, Positional } from '../main.js';
import type { CommandResult } from '../output.js';
import { readSecret } from '../prompter.js';
import { currentInstall } from '../install.js';
import { CONNECT_A_MODEL, hasAnthropicProfile, keyless, resolveRoles, type ResolvedRoles } from '../roles.js';
import { table, type Style } from '../style.js';
import { PACKAGE, VERSION } from '../version.js';

const rel = (base: { cwd: string }, p: string): string => toPosix(path.relative(base.cwd, p)) || '.';

// ── init ────────────────────────────────────────────────────────────────────

async function init(io: CliIO, globals: GlobalOptions, _args: Positional, opts: Options): Promise<CommandResult> {
  const s = streams(io, globals);
  const cwd = path.resolve(io.cwd, globals.cwd ?? '.');
  const root = await findWorkspaceRoot(cwd);
  const result = await initWorkspace(root, { instructions: opts.instructions !== false });
  if (opts.trust) await new TrustStore(io.ctx).trust(root);
  const lines = [`Zest workspace: ${root}`];
  for (const f of result.created) lines.push(`  ${s.out.green('+')} ${rel({ cwd }, f)}`);
  for (const f of result.existing) lines.push(`  ${s.out.dim(`= ${rel({ cwd }, f)} (kept)`)}`);
  if (opts.trust) lines.push(`  ${s.out.green(s.out.glyph.check)} trusted: .zest/config.json may now set permissions, MCP servers, providers and commands`);
  lines.push(
    '',
    'Next:',
    '  Edit ZEST.md with your design principles, brand rules and constraints.',
    '  zest doctor            check browser, credentials and configuration',
    '  zest design "…"        design something',
  );
  return { json: { root, created: result.created, existing: result.existing, trusted: Boolean(opts.trust) }, text: lines.join('\n') };
}

// ── config ──────────────────────────────────────────────────────────────────

/** Leaf paths of a configuration object (arrays and empty objects are leaves). */
function leaves(value: unknown, prefix = ''): Array<[string, unknown]> {
  if (!isPlainObject(value) || (Object.keys(value).length === 0 && prefix)) return [[prefix, value]];
  return Object.entries(value).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k));
}

function layerOf(provenance: Map<string, ConfigLayer>, p: string): ConfigLayer {
  for (let q = p; q; q = q.includes('.') ? q.slice(0, q.lastIndexOf('.')) : '') {
    const hit = provenance.get(q);
    if (hit) return hit;
  }
  return 'default';
}

async function config(base: BaseContext, _args: Positional, opts: Options): Promise<CommandResult> {
  const { loaded } = base;
  const s = base.out;
  if (opts.explain) {
    const rows = leaves(loaded.config).map(([p, v]) => ({ path: p, value: v, source: layerOf(loaded.provenance, p) }));
    const where = (layer: ConfigLayer): string =>
      layer === 'user' ? loaded.paths.user : layer === 'project' ? (loaded.paths.project ?? 'project') : layer === 'env' ? 'environment' : layer === 'cli' ? 'command line' : 'default';
    const text = [
      s.dim(`Precedence: command line > environment > project (${loaded.paths.project ?? 'none'}) > user (${loaded.paths.user}) > defaults`),
      base.trusted ? '' : s.dim('This workspace is not trusted: the project file cannot set permissions, mcp, providers, preview.command, renderer.executablePath or shell.'),
      '',
      table(rows.map((r) => [r.path, JSON.stringify(r.value), r.source === 'default' ? s.dim('default') : s.cyan(where(r.source))])),
    ]
      .filter((l, i) => l !== '' || i === 2)
      .join('\n');
    return { json: { paths: loaded.paths, trusted: base.trusted, warnings: loaded.warnings, settings: rows }, text };
  }
  return { json: { paths: loaded.paths, config: loaded.config }, text: JSON.stringify(loaded.config, null, 2) };
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function configGet(base: BaseContext, args: Positional): Promise<CommandResult> {
  const key = args[0] as string;
  const value = getPath(base.config, key);
  if (value === undefined) throw new ZestError('not_found', `There is no setting "${key}".`, { hint: 'zest config --explain lists every setting.' });
  return { json: { key, value, source: layerOf(base.loaded.provenance, key) }, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) };
}

const SECRET_KEY = /(api[-_]?key|token|secret|password)$/i;

async function configSet(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const key = args[0] as string;
  const raw = args[1] as string | undefined;
  const unset = raw === undefined;
  if (!unset && SECRET_KEY.test(key)) {
    throw new ZestError('usage', `Secrets never go into configuration files (${key}).`, { hint: 'Use `zest auth <provider>` or the provider\'s environment variable (apiKeyEnv).' });
  }
  const file = opts.project ? projectConfigPath(base.root) : userConfigPath(base.ctx);
  await updateConfigFile(file, key, unset ? undefined : parseValue(raw));
  if (opts.project && !base.trusted && /^(permissions|mcp|providers|shell)(\.|$)|^preview\.command$|^renderer\.executablePath$/.test(key)) {
    base.warn(`${key} in the project file takes effect only once you trust this workspace (zest trust).`);
  }
  return { json: { key, value: unset ? null : parseValue(raw), file }, text: unset ? `Removed ${key} from ${file}.` : `Set ${key} in ${file}.` };
}

async function configPath(base: BaseContext): Promise<CommandResult> {
  const { paths } = base.loaded;
  return { json: paths, text: [`user     ${paths.user}`, `project  ${paths.project ?? '(no workspace)'}`].join('\n') };
}

// ── models ──────────────────────────────────────────────────────────────────

export function rolesText(s: Style, roles: ResolvedRoles): string {
  return table(
    roles.status.map((r) => [
      r.role,
      r.resolved ? s.bold(r.resolved) : s.dim(r.configured === 'none' ? 'none' : 'not available'),
      r.credential ? s.dim(r.credential) : '',
      r.problem ? s.red(r.problem) : r.hint ? s.dim(r.hint) : '',
    ]),
  );
}

async function models(base: BaseContext): Promise<CommandResult> {
  const roles = await resolveRoles(base);
  const s = base.out;
  const providers = await Promise.all(
    Object.entries(base.config.providers).map(async ([id, p]) => {
      let credential: string | null = null;
      try {
        credential = (await resolveCredential(id, p, base.ctx, base.credentials))?.source ?? null;
      } catch {
        credential = null;
      }
      if (!credential && p.type === 'anthropic') credential = getEnv(base.ctx, 'ANTHROPIC_AUTH_TOKEN') ? 'env:ANTHROPIC_AUTH_TOKEN' : (await hasAnthropicProfile(base.ctx)) ? 'ant profile' : null;
      return { id, type: p.type, baseUrl: p.baseUrl ?? null, credential, models: Object.keys(p.models ?? {}), priced: Object.keys(p.pricing ?? {}) };
    }),
  );
  const mode = roles.orchestration ? 'agent mode (orchestration model + tools)' : roles.design ? 'design pipeline (the design model generates; Zest renders, checks and refines)' : 'nothing: no design or orchestration model is available';
  const text = [
    s.bold('Roles'),
    rolesText(s, roles),
    '',
    `zest design runs: ${mode}`,
    '',
    s.bold('Providers'),
    table(providers.map((p) => [p.id, p.type, p.baseUrl ?? s.dim('(default endpoint)'), p.credential ? s.green(p.credential) : s.dim(keyless(p) ? 'none needed (local)' : 'no credential')])),
  ].join('\n');
  return { json: { roles: roles.status, providers, mode: roles.orchestration ? 'agent' : roles.design ? 'pipeline' : null }, text };
}

// ── doctor ──────────────────────────────────────────────────────────────────

type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
interface Check {
  id: string;
  status: CheckStatus;
  title: string;
  detail: string;
  hint?: string;
}

function versionAtLeast(version: string, min: [number, number, number]): boolean {
  const [a = 0, b = 0, c = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  return a !== min[0] ? a > min[0] : b !== min[1] ? b > min[1] : c >= min[2];
}

async function doctor(io: CliIO, globals: GlobalOptions, _args: Positional, opts: Options): Promise<CommandResult> {
  const live = Boolean(opts.live);
  const checks: Check[] = [];
  const add = (c: Check): void => void checks.push(c);
  const s = streams(io, globals);

  add(
    versionAtLeast(process.versions.node, [22, 13, 0])
      ? { id: 'node', status: 'ok', title: 'Node.js', detail: process.versions.node }
      : { id: 'node', status: 'fail', title: 'Node.js', detail: `${process.versions.node} (22.13 or newer is required)`, hint: 'Install Node.js 22.13 or newer.' },
  );
  const t = io.stderrTerminal;
  add({ id: 'terminal', status: 'ok', title: 'Terminal', detail: `${t.isTTY ? 'interactive' : 'not a terminal'} · ${['no color', '16 colors', '256 colors', 'truecolor'][t.colorLevel]} · ${t.unicode ? 'unicode' : 'ascii'}${t.ci ? ' · CI' : ''}` });

  let base: BaseContext | undefined;
  try {
    base = await loadBase(io, globals);
    const w = base.loaded.warnings;
    const files = [
      ...((await pathExists(base.loaded.paths.user)) ? ['user'] : []),
      ...(base.loaded.paths.project && (await pathExists(base.loaded.paths.project)) ? ['project'] : []),
    ];
    add({ id: 'config', status: w.length ? 'warn' : 'ok', title: 'Configuration', detail: w.length ? w.join(' ') : `valid (${files.length ? `${files.join(' + ')} file${files.length > 1 ? 's' : ''}` : 'defaults only'})` });
  } catch (error) {
    const z = toZestError(error);
    add({ id: 'config', status: 'fail', title: 'Configuration', detail: z.message, ...(z.hint ? { hint: z.hint } : {}) });
  }

  if (base) {
    const shell = resolveShell(base.ctx, base.config.shell);
    add({ id: 'platform', status: 'ok', title: 'Platform', detail: `${base.ctx.platform} ${arch()} · shell ${shell.displayName}` });
    const layout = zestLayout(base.root);
    const hasZest = await pathExists(layout.dir);
    const hasMd = await pathExists(layout.instructions);
    add({
      id: 'workspace',
      status: 'ok',
      title: 'Workspace',
      detail: `${base.root}${hasZest ? '' : ' (no .zest/ yet)'}${hasMd ? ' · ZEST.md' : ''} · ${base.trusted ? 'trusted' : 'not trusted'}`,
      ...(hasZest ? {} : { hint: 'zest init creates .zest/ and a ZEST.md for project instructions.' }),
    });
    const keyring = await base.credentials.available().catch(() => false);
    add(
      keyring
        ? { id: 'credential-store', status: 'ok', title: 'Credential store', detail: base.credentials.name }
        : {
            id: 'credential-store',
            status: 'warn',
            title: 'Credential store',
            detail: `not available${base.credentials.unavailableReason?.() ? `: ${base.credentials.unavailableReason()}` : ''}; keys come from environment variables only`, hint: 'Set provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, …) in the environment, or sign in with `ant auth login` for Anthropic; local servers need no key.' },
    );

    const roles = await resolveRoles(base);
    for (const r of roles.status) {
      const explicit = r.configured !== 'auto' && r.configured !== 'none';
      if (r.resolved) add({ id: `role:${r.role}`, status: 'ok', title: `Role ${r.role}`, detail: `${r.resolved} (${r.credential})` });
      else if (r.problem) add({ id: `role:${r.role}`, status: explicit && r.role !== 'design' ? 'fail' : 'warn', title: `Role ${r.role}`, detail: r.problem, ...(r.hint ? { hint: r.hint } : {}) });
      else add({ id: `role:${r.role}`, status: 'skip', title: `Role ${r.role}`, detail: r.configured === 'none' ? 'none' : 'not configured', ...(r.hint ? { hint: r.hint } : {}) });
    }
    if (!roles.design && !roles.orchestration) {
      add({ id: 'models', status: 'fail', title: 'Models', detail: 'Neither a design model nor an orchestration model is available, so Zest cannot design anything.', hint: CONNECT_A_MODEL });
    }
    if (live) {
      const seen = new Set<string>();
      const targets: Array<[string, { verify?: (signal?: AbortSignal) => Promise<string> }]> = [];
      if (roles.design) targets.push([`${roles.design.provider}/${roles.design.model}`, roles.design]);
      for (const m of [roles.orchestration, roles.vision, roles.engineering]) if (m) targets.push([`${m.provider}/${m.model}`, m]);
      for (const [name, m] of targets) {
        if (seen.has(name)) continue;
        seen.add(name);
        if (!m.verify) {
          add({ id: `live:${name}`, status: 'skip', title: `Live ${name}`, detail: 'this provider has no free check' });
          continue;
        }
        try {
          add({ id: `live:${name}`, status: 'ok', title: `Live ${name}`, detail: await m.verify(AbortSignal.timeout(30_000)) });
        } catch (error) {
          const z = toZestError(error);
          add({ id: `live:${name}`, status: 'fail', title: `Live ${name}`, detail: `${z.code}: ${z.message}`, ...(z.hint ? { hint: z.hint } : {}) });
        }
      }
    }

    try {
      const b = await resolveBrowser({ ctx: base.ctx, ...(base.config.renderer.executablePath ? { configured: base.config.renderer.executablePath } : {}) });
      add({ id: 'browser', status: 'ok', title: 'Browser', detail: `${b.executablePath} (${b.source})` });
      try {
        await loadPlaywright();
        add({ id: 'playwright', status: 'ok', title: 'Renderer', detail: 'playwright-core loads' });
      } catch (error) {
        add({ id: 'playwright', status: 'fail', title: 'Renderer', detail: toZestError(error).message });
      }
      if (live) {
        const manager = new BrowserManager({ ctx: base.ctx, executablePath: b.executablePath, headless: true });
        try {
          const page = await manager.open({ name: 'check', width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
          await page.navigate('data:text/html,<title>zest</title><p>ok</p>');
          const version = (await manager.browser()).browser.version();
          add({ id: 'browser-launch', status: 'ok', title: 'Browser launch', detail: `started ${version} and rendered a page` });
        } catch (error) {
          const z = toZestError(error);
          add({ id: 'browser-launch', status: 'fail', title: 'Browser launch', detail: z.message, ...(z.hint ? { hint: z.hint } : {}) });
        } finally {
          await manager.close();
        }
      }
    } catch (error) {
      const z = toZestError(error);
      add({ id: 'browser', status: 'fail', title: 'Browser', detail: z.message, ...(z.hint ? { hint: z.hint } : {}) });
    }
  }

  try {
    SessionStore.open(':memory:').close();
    add({ id: 'sessions', status: 'ok', title: 'Session store', detail: 'node:sqlite works' });
  } catch (error) {
    add({ id: 'sessions', status: 'fail', title: 'Session store', detail: toZestError(error).message, hint: 'Node.js 22.13 or newer provides node:sqlite.' });
  }

  const ok = !checks.some((c) => c.status === 'fail');
  const mark = (st: CheckStatus): string => (st === 'ok' ? s.out.green(s.out.glyph.check) : st === 'warn' ? s.out.yellow(s.out.glyph.warn) : st === 'fail' ? s.out.red(s.out.glyph.cross) : s.out.dim(s.out.glyph.dot));
  const lines = [`${s.out.bold(`Zest ${VERSION}`)} doctor${live ? ' (live)' : ''}`, ''];
  lines.push(table(checks.map((c) => [mark(c.status), c.title, c.detail])));
  const hints = checks.filter((c) => c.hint && c.status !== 'ok');
  if (hints.length) lines.push('', ...hints.map((c) => `${mark(c.status)} ${c.title}: ${c.hint}`));
  if (!live) lines.push('', s.out.dim('zest doctor --live also checks each credential with a free request and starts the browser.'));
  return { exitCode: ok ? EXIT_CODES.success : EXIT_CODES.failure, json: { version: VERSION, live, ok, checks }, text: lines.join('\n') };
}

// ── auth ────────────────────────────────────────────────────────────────────

async function auth(base: BaseContext, args: Positional, opts: Options): Promise<CommandResult> {
  const id = args[0] as string | undefined;
  const s = base.out;
  if (!id) {
    const rows = await Promise.all(
      Object.entries(base.config.providers).map(async ([pid, p]) => {
        let source: string | null = null;
        try {
          source = (await resolveCredential(pid, p, base.ctx, base.credentials))?.source ?? null;
        } catch {
          source = null;
        }
        if (!source && p.type === 'anthropic') source = getEnv(base.ctx, 'ANTHROPIC_AUTH_TOKEN') ? 'env:ANTHROPIC_AUTH_TOKEN' : (await hasAnthropicProfile(base.ctx)) ? 'ant profile' : null;
        return { provider: pid, type: p.type, env: p.apiKeyEnv ?? null, credential: source };
      }),
    );
    const store = (await base.credentials.available().catch(() => false)) ? base.credentials.name : 'not available';
    return {
      json: { store, providers: rows },
      text: [table(rows.map((r) => [r.provider, r.credential ? s.green(r.credential) : s.dim('none'), s.dim(r.env ? `env ${r.env}` : '')])), '', s.dim(`Credential store: ${store}. Environment variables take precedence over stored keys.`)].join('\n'),
    };
  }
  const provider = base.config.providers[id];
  if (!provider) throw new ZestError('usage', `There is no provider "${id}".`, { hint: `Configured: ${Object.keys(base.config.providers).join(', ')}.` });
  if (opts.remove) {
    const removed = await base.credentials.delete(id);
    return { json: { provider: id, removed }, text: removed ? `Removed the stored key for ${id}.` : `No key for ${id} was stored.` };
  }
  if (!(await base.credentials.available().catch(() => false))) {
    throw new ZestError('unsupported', 'The OS credential store is not available here.', { hint: `Set ${provider.apiKeyEnv ?? 'the provider\'s environment variable'} instead.` });
  }
  if (provider.type === 'anthropic') {
    base.info(s.dim('Tip: `ant auth login` signs in with your browser, with no key to manage; Zest uses that sign-in automatically.'));
  }
  if (base.globals.nonInteractive && base.io.stdin.isTTY) throw new ZestError('usage', 'Pipe the key on stdin, e.g. `printenv OPENAI_API_KEY | zest auth openai`.');
  const key = await readSecret(base.io, `API key for ${id}`, base.err);
  if (!key) throw new ZestError('usage', 'No key was entered.');
  redactor.addSecret(key);
  await base.credentials.set(id, key);
  const env = provider.apiKeyEnv;
  return {
    json: { provider: id, stored: true, store: base.credentials.name },
    text: `Saved the key for ${id} in the OS credential store.${env ? ` ${env}, when set, still takes precedence.` : ''}`,
  };
}

// ── trust ───────────────────────────────────────────────────────────────────

async function trust(base: BaseContext, _args: Positional, opts: Options): Promise<CommandResult> {
  if (opts.list) {
    const list = await base.trustStore.list();
    return { json: { workspaces: list }, text: list.length ? table(list.map((w) => [w.path, base.out.dim(w.trustedAt)])) : 'No trusted workspaces.' };
  }
  if (opts.revoke) {
    const removed = await base.trustStore.revoke(base.root);
    return { json: { root: base.root, trusted: false }, text: removed ? `${base.root} is no longer trusted.` : `${base.root} was not trusted.` };
  }
  await base.trustStore.trust(base.root);
  return {
    json: { root: base.root, trusted: true },
    text: `Trusted ${base.root}.\nIts .zest/config.json may now set permissions, MCP servers, providers, preview.command, renderer.executablePath and shell.`,
  };
}

// ── update ──────────────────────────────────────────────────────────────────

function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => v.split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return a.includes('-') === b.includes('-') ? 0 : a.includes('-') ? -1 : 1;
}

async function update(io: CliIO, globals: GlobalOptions): Promise<CommandResult> {
  const s = streams(io, globals);
  const registry = (getEnv(io.ctx, 'npm_config_registry') ?? 'https://registry.npmjs.org/').replace(/\/?$/, '/');
  const url = `${registry}${PACKAGE.name.replace('/', '%2f')}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new ZestError('io_error', `Could not reach the package registry (${registry}): ${(error as Error).message}`, { hint: 'Check the network, or set npm_config_registry to a reachable registry.' });
  }
  if (res.status === 404) {
    return { json: { current: VERSION, latest: null, updateAvailable: false, published: false }, text: `${PACKAGE.name} is not published on ${registry} yet. This is version ${VERSION}.` };
  }
  if (!res.ok) throw new ZestError('io_error', `The package registry answered ${res.status} for ${PACKAGE.name}.`);
  const body = (await res.json()) as { 'dist-tags'?: { latest?: unknown } };
  const latest = typeof body['dist-tags']?.latest === 'string' ? body['dist-tags'].latest : null;
  if (!latest) throw new ZestError('io_error', `The registry entry for ${PACKAGE.name} has no "latest" version.`);
  const newer = compareVersions(latest, VERSION) > 0;
  const install = currentInstall();
  const text = newer
    ? `Zest ${latest} is available (this is ${VERSION}).\nUpdate with: ${s.out.bold(install.upgrade)}`
    : `Zest ${VERSION} is up to date${latest !== VERSION ? ` (the registry's latest is ${latest})` : ''}.`;
  return { json: { current: VERSION, latest, updateAvailable: newer, published: true, install: install.kind, upgrade: install.upgrade }, text };
}

// ── registration ────────────────────────────────────────────────────────────

export function registerSetupCommands(program: Command, app: App): void {
  program
    .command('init')
    .description('create .zest/ and a ZEST.md for project instructions (never overwrites)')
    .option('--no-instructions', 'do not create ZEST.md')
    .option('--trust', 'also trust this workspace (its .zest/config.json may set permissions, MCP servers, providers, commands)')
    .action(app.raw(init));

  const cfg = program
    .command('config')
    .description('show the effective configuration (--explain: where each value comes from)')
    .option('--explain', 'list every setting with the layer that set it')
    .action(app.action(config));
  cfg.command('get').description('print one setting').argument('<key>', 'dotted key, e.g. budgets.maxRefinements').action(app.action(configGet));
  cfg
    .command('set')
    .description('set one setting in the user file (or --project)')
    .argument('<key>', 'dotted key')
    .argument('<value>', 'JSON value or plain string')
    .option('--project', 'write .zest/config.json instead of the user file')
    .action(app.action(configSet));
  cfg.command('unset').description('remove one setting from the user file (or --project)').argument('<key>', 'dotted key').option('--project', 'edit .zest/config.json').action(app.action(configSet));
  cfg.command('path').description('print the configuration file locations').action(app.action(configPath));

  program.command('models').description('show which model fills each role, and the configured providers').action(app.action(models));

  program
    .command('doctor')
    .description('check Node.js, configuration, credentials, models and the browser')
    .option('--live', 'also verify each credential with a free request and start the browser')
    .action(app.raw(doctor));

  program
    .command('auth')
    .description('store a provider API key in the OS credential store (no argument: show where each credential comes from)')
    .argument('[provider]', 'provider id, e.g. anthropic, openai, gemini, juice')
    .option('--remove', 'remove the stored key')
    .action(app.action(auth));

  program
    .command('trust')
    .description('trust this workspace, so its .zest/config.json may set permissions, MCP servers, providers and commands')
    .option('--revoke', 'stop trusting it')
    .option('--list', 'list trusted workspaces')
    .action(app.action(trust));

  program.command('update').description('check the package registry for a newer Zest').action(app.raw(update));

}
