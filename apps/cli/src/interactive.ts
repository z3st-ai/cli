import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ContextManager, estimateTokens, eventPrompter } from '@zest/agent';
import { ZestError, redactor, resolveAppDirs, textOf, writeFileAtomic } from '@zest/core';
import { TOKEN_CATEGORIES } from '@zest/design';
import { PERMISSION_MODES, type PermissionMode, type Prompter } from '@zest/permissions';
import type { SessionRecord } from '@zest/sessions';
import { runTui, totalTokens, type OutputBlock, type SlashCommand, type StartupInfo, type StatusSnapshot, type Turn, type TuiController } from '@zest/tui';
import { toPosix } from '@zest/workspace';
import { agentPrompt, refineSession } from './commands/design.js';
import { statusText } from './commands/mcp.js';
import { critiqueIn, screenshotIn, startPreviewIn, tokensIn } from './commands/page.js';
import { RECOVERY_PROMPT, sessionExport, sessionMarkdown } from './commands/sessions.js';
import { rolesText } from './commands/setup.js';
import { loadBase, type BaseContext } from './context.js';
import type { GlobalOptions } from './globals.js';
import type { CliIO } from './io.js';
import type { CommandResult } from './output.js';
import { CONNECT_A_MODEL, resolveRoles } from './roles.js';
import { runAgent, runPipeline } from './run.js';
import { openRun, requireRenderer, type Run } from './runtime.js';
import { stripAnsi, table } from './style.js';
import { VERSION } from './version.js';

type Mode = 'auto' | 'agent' | 'pipeline';

const MODES: readonly Mode[] = ['auto', 'agent', 'pipeline'];
const HISTORY_MAX = 500;
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** Lines the CLI writes (progress, warnings) go into the request that is running, or wait for the next one. */
class Lines {
  turn: Turn | undefined;
  pending: OutputBlock[] = [];

  write(block: OutputBlock): void {
    if (this.turn) this.turn.print(block);
    else this.pending.push(block);
  }

  flush(): void {
    const blocks = this.pending;
    this.pending = [];
    for (const b of blocks) this.turn?.print(b);
  }
}

function tildify(p: string, home: string): string {
  if (!home) return p;
  const rel = path.relative(home, p);
  if (rel === '') return '~';
  return rel.startsWith('..') || path.isAbsolute(rel) ? p : `~${path.sep}${rel}`;
}

function sessionLabel(s: SessionRecord): string {
  return `${s.id}${s.title ? ` "${s.title}"` : ''}`;
}

/**
 * The interactive interface's controller: one open run for
 * the whole interface, a current session that plain requests continue, and
 * the slash commands. The interface (`@zest/tui`) only renders and reads
 * keys; everything here goes through the same functions as the commands.
 */
export class InteractiveController implements TuiController {
  readonly #run: Run;
  readonly #lines: Lines;
  readonly #historyFile: string;
  #session: SessionRecord | undefined;
  #mode: Mode = 'auto';
  #tokens = 0;
  #cost = 0;
  #priced = false;
  #closed = false;

  private constructor(run: Run, lines: Lines, historyFile: string) {
    this.#run = run;
    this.#lines = lines;
    this.#historyFile = historyFile;
  }

  /** Opens the run behind the interface. Progress and warnings are routed into the transcript. */
  static async open(base: BaseContext, options: { historyFile?: string } = {}): Promise<InteractiveController> {
    const lines = new Lines();
    const clean = (line: string): string => stripAnsi(redactor.redact(line)).trim();
    const tuiBase: BaseContext = {
      ...base,
      interactive: true,
      // Text goes to stdout, where the interface draws.
      err: base.out,
      info: (line) => {
        const text = clean(line);
        if (text) lines.write({ kind: 'progress', text });
      },
      warn: (line) => lines.write({ kind: 'notice', level: 'warning', text: clean(line) }),
    };
    // Permission questions become events of the running request; with none running, the answer is no.
    const prompter: Prompter = (prompt, signal) => {
      const turn = lines.turn;
      if (!turn) return Promise.resolve('deny');
      return eventPrompter((e) => turn.emit(e))(prompt, signal ?? turn.signal);
    };
    const run = await openRun(tuiBase, { browser: true, designTool: true, interrupts: false, prompter: { prompter } });
    return new InteractiveController(run, lines, options.historyFile ?? path.join(resolveAppDirs(base.ctx).data, 'history.jsonl'));
  }

  get run(): Run {
    return this.#run;
  }

  get session(): SessionRecord | undefined {
    return this.#session;
  }

  #effectiveMode(): 'agent' | 'pipeline' {
    if (this.#mode !== 'auto') return this.#mode;
    return this.#run.roles.orchestration ? 'agent' : 'pipeline';
  }

  #resolved(role: string): string | null {
    return this.#run.roles.status.find((s) => s.role === role)?.resolved ?? null;
  }

  startup(): StartupInfo {
    const run = this.#run;
    const { base } = run;
    const orchestration = this.#resolved('orchestration');
    const design = this.#resolved('design');
    const mode = this.#effectiveMode();
    const rows: StartupInfo['rows'] = [
      ['Model', orchestration ?? design ?? 'none'],
      ...(orchestration && design ? ([['Design', design]] as Array<[string, string]>) : []),
      ['Workspace', tildify(base.root, base.ctx.homedir)],
      ['Renderer', run.browserInfo ? `${path.basename(run.browserInfo.executablePath).replace(/\.exe$/i, '')}${base.config.renderer.headless ? ' (headless)' : ''}` : 'no browser found'],
      ['Mode', mode === 'agent' ? 'Agent' : 'Design pipeline'],
      ['Permissions', run.permissions.policy.mode],
    ];
    const notes: string[] = [];
    for (const s of run.roles.status) {
      if (s.problem) notes.push(`${s.role}: ${s.problem}${s.hint ? ` ${s.hint}` : ''}`);
      else if (s.role === 'orchestration' && !s.resolved && s.hint) notes.push(s.hint);
    }
    if (!orchestration && !design) notes.push(`No model is available. ${CONNECT_A_MODEL} Then restart Zest.`);
    if (run.browserProblem) notes.push(`No browser, so pages cannot be rendered or checked: ${run.browserProblem}`);
    // Anything said while opening the run (a configuration warning, say).
    for (const b of this.#lines.pending.splice(0)) if (b.kind !== 'markdown') notes.push(b.text);
    return { version: VERSION, tagline: 'The design-native agent harness.', rows, notes, placeholder: 'Describe what you want to design...' };
  }

  status(): StatusSnapshot {
    const run = this.#run;
    const live = this.#lines.turn ? run.budget : undefined;
    const tokens = this.#tokens + (live ? totalTokens(live.usage) : 0);
    const liveCost = live?.costUsd ?? null;
    const priced = this.#priced || liveCost !== null;
    return {
      model: this.#resolved(this.#effectiveMode() === 'agent' ? 'orchestration' : 'design') ?? 'no model',
      mode: this.#mode === 'auto' ? this.#effectiveMode() : `${this.#mode} (fixed)`,
      permissions: run.permissions.policy.mode,
      ...(this.#session ? { session: this.#session.title ?? this.#session.id } : {}),
      ...(tokens ? { tokens } : {}),
      ...(priced ? { costUsd: this.#cost + (liveCost ?? 0) } : {}),
    };
  }

  commands(): SlashCommand[] {
    const paths = (arg: string): Promise<string[]> => this.completePath(arg);
    return [
      { name: 'design', description: 'start a new design session with this request', args: '<request>' },
      { name: 'refine', description: 'refine the current design (or fix what the evaluation finds)', args: '[change]' },
      { name: 'critique', description: 'render a page or the project and check it', args: '[target]', complete: paths },
      { name: 'preview', description: 'start a local preview and print its URL', args: '[path]', complete: paths },
      { name: 'screenshot', description: 'capture a page or the project', args: '[target]', complete: paths },
      { name: 'tokens', description: "list the project's design tokens", args: '[category]', complete: () => [...TOKEN_CATEGORIES] },
      { name: 'model', description: 'show the models, or switch the orchestration model', args: '[provider/model]', complete: () => this.#modelRefs() },
      { name: 'mode', description: 'agent, pipeline, or auto (agent when a model is available)', args: '[mode]', complete: () => [...MODES] },
      { name: 'context', description: "how much of the model's context the session uses" },
      { name: 'permissions', description: 'show the rules and grants, or change the mode', args: '[mode]', complete: () => [...PERMISSION_MODES] },
      { name: 'status', description: 'workspace, models, renderer, session and usage' },
      { name: 'compact', description: "summarize the session's context to free room" },
      { name: 'new', description: 'start a new session with the next request' },
      { name: 'resume', description: 'switch to an earlier session', args: '[session]', complete: () => this.#sessionIds() },
      { name: 'sessions', description: "list this workspace's sessions" },
      { name: 'export', description: 'export the session to .zest/artifacts', args: '[md|json]', complete: () => ['md', 'json'] },
      { name: 'mcp', description: 'connect the MCP servers and show their tools' },
      { name: 'settings', description: 'where the configuration lives and what it sets' },
    ];
  }

  #modelRefs(): string[] {
    const refs = new Set<string>();
    for (const [id, p] of Object.entries(this.#run.base.config.providers)) {
      if (p.type === 'juice') continue;
      for (const model of Object.keys(p.models ?? {})) refs.add(`${id}/${model}`);
      if (p.type === 'anthropic') for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) refs.add(`${id}/${m}`);
    }
    refs.add('auto');
    return [...refs];
  }

  #sessionIds(): string[] {
    return this.#run.store.listSessions({ limit: 20 }).map((s) => s.id);
  }

  async #withTurn(turn: Turn, fn: () => Promise<void>): Promise<void> {
    const run = this.#run;
    this.#lines.turn = turn;
    this.#lines.flush();
    // Each request has its own budgets (time, iterations, generations, tokens, cost).
    run.resetBudget();
    run.frontEnd = { emit: turn.emit, signal: turn.signal };
    try {
      await fn();
    } finally {
      const budget = run.budget;
      this.#tokens += totalTokens(budget.usage);
      if (budget.costUsd !== null) {
        this.#cost += budget.costUsd;
        this.#priced = true;
      }
      run.frontEnd = undefined;
      this.#lines.turn = undefined;
      if (this.#session) this.#session = run.store.getSession(this.#session.id);
    }
  }

  #adopt(result: CommandResult): void {
    const id = (result.json as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof id === 'string') this.#session = this.#run.store.getSession(id);
  }

  /** "@path" mentions of files in the workspace, for the agent. */
  async #mentions(text: string): Promise<string[]> {
    const found: string[] = [];
    for (const m of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
      const rel = m[1]!.replace(/[.,;:!?)]+$/, '');
      try {
        const resolved = await this.#run.workspace.resolveInside(path.resolve(this.#run.base.cwd, rel));
        if (resolved.exists && !found.includes(resolved.relative)) found.push(resolved.relative);
      } catch {
        // Outside the workspace or not a path: left as written.
      }
    }
    return found;
  }

  async #request(text: string, turn: Turn, options: { fresh: boolean }): Promise<void> {
    const run = this.#run;
    const mode = this.#effectiveMode();
    let session = options.fresh ? undefined : this.#session;
    if (session && this.#mode !== 'auto' && session.mode !== this.#mode) {
      turn.print({ kind: 'notice', level: 'info', text: `Starting a new ${this.#mode} session: the current one runs in ${session.mode} mode.` });
      session = undefined;
    }
    const useMode = session?.mode ?? mode;
    let result: CommandResult;
    if (useMode === 'agent') {
      const mentioned = await this.#mentions(text);
      const prompt = mentioned.length ? `${text}\n\nFiles the user mentioned: ${mentioned.map((m) => `\`${m}\``).join(', ')}.` : text;
      result = await runAgent(run, { prompt: agentPrompt(prompt, {}, undefined), ...(session ? { session } : {}) });
    } else if (session) {
      result = await refineSession(run, session, text, {});
    } else {
      result = await runPipeline(run, { requirement: text });
    }
    this.#adopt(result);
    if (useMode === 'pipeline' && result.text) {
      turn.print({ kind: 'notice', level: result.exitCode ? 'warning' : 'success', text: result.text });
    }
  }

  async submit(text: string, turn: Turn): Promise<void> {
    await this.#withTurn(turn, () => this.#request(text, turn, { fresh: false }));
  }

  async command(name: string, args: string, turn: Turn): Promise<void> {
    await this.#withTurn(turn, () => this.#command(name, args, turn));
  }

  async #command(name: string, args: string, turn: Turn): Promise<void> {
    const run = this.#run;
    const { base, store } = run;
    const print = (block: OutputBlock): void => turn.print(block);
    const text = (result: CommandResult): void => {
      if (result.text) print({ kind: 'text', text: redactor.redact(result.text.replace(/\n+$/, '')) });
    };
    const target = args || undefined;
    switch (name) {
      case 'design': {
        if (!args) throw new ZestError('usage', 'Say what to design, e.g. /design A pricing page for a note-taking app.');
        return this.#request(args, turn, { fresh: true });
      }
      case 'refine': {
        const session = this.#session ?? store.mostRecentSession();
        if (!session) throw new ZestError('not_found', 'There is no session to refine yet.', { hint: 'Describe what you want to design first.' });
        const result = await refineSession(run, session, args, {});
        this.#adopt(result);
        if (session.mode === 'pipeline' && result.text) print({ kind: 'notice', level: result.exitCode ? 'warning' : 'success', text: result.text });
        return;
      }
      case 'critique':
        return text(await critiqueIn(run, target, {}, turn.signal));
      case 'screenshot':
        return text(await screenshotIn(run, target, {}, turn.signal));
      case 'preview': {
        requireRenderer(run);
        const { started, url } = await startPreviewIn(run, target, {});
        print({ kind: 'notice', level: 'success', text: `Preview: ${url}`, hint: `${started.kind === 'dev' ? `Dev server \`${started.command}\`` : `Static server for ${started.root}`}; it stops when you quit Zest.` });
        return;
      }
      case 'tokens': {
        if (args && !(TOKEN_CATEGORIES as readonly string[]).includes(args)) throw new ZestError('usage', `Unknown token category "${args}".`, { hint: `One of: ${TOKEN_CATEGORIES.join(', ')}.` });
        return text(await tokensIn(run, args ? { category: args } : {}));
      }
      case 'model':
        return this.#model(args, print);
      case 'mode': {
        if (!args) {
          print({ kind: 'text', text: `Mode: ${this.#mode}${this.#mode === 'auto' ? ` (requests run as ${this.#effectiveMode()})` : ''}. Choose one of: ${MODES.join(', ')}.` });
          return;
        }
        const mode = args.toLowerCase() as Mode;
        if (!MODES.includes(mode)) throw new ZestError('usage', `Unknown mode "${args}".`, { hint: `One of: ${MODES.join(', ')}.` });
        this.#mode = mode;
        if (mode === 'agent' && !run.roles.orchestration) print({ kind: 'notice', level: 'warning', text: 'There is no orchestration model, so agent requests will fail.', hint: `Switch to any model now with /model provider/model. ${CONNECT_A_MODEL}` });
        if (mode === 'pipeline' && !run.roles.design) print({ kind: 'notice', level: 'warning', text: 'There is no design model, so pipeline requests will fail.', hint: 'models.design "auto" uses the orchestration model; or set models.design to any provider/model (or a design service such as juice/juice-1), then restart Zest.' });
        print({ kind: 'notice', level: 'success', text: `Mode: ${mode}${mode === 'auto' ? ` (requests run as ${this.#effectiveMode()})` : ''}.` });
        return;
      }
      case 'context':
        return this.#context(print);
      case 'permissions':
        return this.#permissions(args, print);
      case 'status':
        return this.#status(print);
      case 'compact':
        return this.#compact(turn);
      case 'new':
        this.#session = undefined;
        print({ kind: 'notice', level: 'success', text: 'The next request starts a new session.' });
        return;
      case 'resume':
        return this.#resume(args, print);
      case 'sessions':
        return this.#sessions(print);
      case 'export': {
        const session = this.#session ?? store.mostRecentSession();
        if (!session) throw new ZestError('not_found', 'There is no session to export yet.');
        const format = (args || 'md').toLowerCase();
        if (format !== 'md' && format !== 'json') throw new ZestError('usage', `Export as md or json (got "${args}").`);
        const file = path.join(run.layout.artifacts, 'sessions', `${session.id}.${format}`);
        const body = format === 'json' ? `${JSON.stringify(sessionExport(store, session), null, 2)}\n` : sessionMarkdown(store, session);
        await writeFileAtomic(file, redactor.redact(body));
        print({ kind: 'notice', level: 'success', text: `Exported ${session.id} to ${toPosix(path.relative(base.cwd, file))}.` });
        return;
      }
      case 'mcp': {
        if (Object.keys(base.config.mcp.servers).length === 0) {
          print({ kind: 'notice', level: 'info', text: 'No MCP servers are configured.', hint: 'Add one with `zest mcp add <name> -- <command> [args…]`, then restart Zest.' });
          return;
        }
        const statuses = await run.connectMcp();
        print({ kind: 'text', text: statusText(base, statuses, false) });
        return;
      }
      case 'settings': {
        const c = base.config;
        const rows: string[][] = [
          ['user file', base.loaded.paths.user],
          ['project file', base.loaded.paths.project ?? '(none)'],
          ['workspace trusted', base.trusted ? 'yes' : 'no (the project file cannot set permissions, providers, mcp, commands)'],
          ['models', Object.entries(c.models).map(([k, v]) => `${k} ${v}`).join(' · ')],
          ['effort', String(c.effort)],
          ['permissions', `${c.permissions.mode}${c.permissions.allowCommands.length ? ` · ${c.permissions.allowCommands.length} allowed commands` : ''}`],
          ['budgets', `${c.budgets.maxIterations} iterations · ${c.budgets.maxToolCalls} tool calls · ${c.budgets.maxDesignGenerations} generations · ${Math.round(c.budgets.maxDurationMs / 60000)} min${c.budgets.maxCostUsd !== undefined ? ` · $${c.budgets.maxCostUsd}` : ''}`],
          ['viewports', run.viewports.map((v) => `${v.name} ${v.width}×${v.height}`).join(' · ')],
        ];
        print({ kind: 'text', text: table(rows.map(([k, v]) => [base.out.dim(k!), v!])) });
        print({ kind: 'notice', level: 'info', text: 'Change settings with `zest config set <key> <value>` or by editing the files; they apply when Zest starts again.' });
        return;
      }
      default:
        throw new ZestError('usage', `There is no command /${name}.`, { hint: '/help lists the commands.' });
    }
  }

  async #model(args: string, print: (b: OutputBlock) => void): Promise<void> {
    const run = this.#run;
    if (!args) {
      print({ kind: 'text', text: rolesText(run.base.out, run.roles) });
      print({ kind: 'notice', level: 'info', text: 'Switch the orchestration model with /model provider/model (for example anthropic/claude-sonnet-5-5), or /model auto.' });
      return;
    }
    const ref = args.trim();
    if (ref !== 'auto' && !/^[\w.-]+\/[\w.:@-]+$/.test(ref)) throw new ZestError('usage', `"${ref}" is not a model reference.`, { hint: 'Use provider/model, e.g. anthropic/claude-sonnet-5-5.' });
    const derived: BaseContext = { ...run.base, config: { ...run.base.config, models: { ...run.base.config.models, orchestration: ref } } };
    const roles = await resolveRoles(derived);
    const status = roles.status.find((s) => s.role === 'orchestration');
    if (!roles.orchestration) {
      throw new ZestError('config_invalid', status?.problem ?? `${ref} is not available.`, { hint: status?.hint ?? 'Check the provider configuration with `zest models`.' });
    }
    run.roles = roles;
    print({ kind: 'notice', level: 'success', text: `Orchestration model: ${status?.resolved ?? ref}.`, hint: 'It applies from the next request, in this interface only (models.orchestration sets it for good).' });
  }

  #context(print: (b: OutputBlock) => void): void {
    const run = this.#run;
    const session = this.#session;
    if (!session) {
      print({ kind: 'notice', level: 'info', text: 'No session yet: the context is empty.' });
      return;
    }
    const messages = run.store.loadContext(session.id);
    if (session.mode !== 'agent') {
      print({ kind: 'text', text: `${sessionLabel(session)} is a design pipeline session: each generation gets the request and the previous design, not a growing conversation. ${messages.length} messages are recorded.` });
      return;
    }
    const system = typeof session.projectContext?.systemPrompt === 'string' ? session.projectContext.systemPrompt : '';
    const tokens = estimateTokens(system, messages, run.engine.specs());
    const model = run.roles.orchestration;
    const window = model?.capabilities.contextWindow;
    const share = window ? ` of ${window.toLocaleString('en-US')} (${Math.round((tokens / window) * 100)}%)` : '';
    print({
      kind: 'text',
      text: [
        `About ${tokens.toLocaleString('en-US')} tokens${share}: the system prompt, ${messages.length} messages and ${run.engine.names.length} tool definitions.`,
        'This is an estimate (about four characters per token). Zest compacts the context on its own when it nears the limit; /compact does it now.',
      ].join('\n'),
    });
  }

  #permissions(args: string, print: (b: OutputBlock) => void): void {
    const permissions = this.#run.permissions;
    if (args) {
      const mode = args.toLowerCase() as PermissionMode;
      if (!(PERMISSION_MODES as readonly string[]).includes(mode)) throw new ZestError('usage', `Unknown permission mode "${args}".`, { hint: `One of: ${PERMISSION_MODES.join(', ')}.` });
      permissions.setMode(mode);
      if (mode === 'unrestricted') print({ kind: 'notice', level: 'warning', text: 'Unrestricted: commands, writes outside the workspace and network access run without asking, until you change the mode or quit.' });
      print({ kind: 'notice', level: 'success', text: `Permission mode: ${mode} (for this interface; permissions.mode sets it for good).` });
      return;
    }
    const p = permissions.policy;
    const list = (values: readonly string[]): string => (values.length ? values.join(', ') : '(none)');
    const grants = permissions.grants.list();
    print({
      kind: 'text',
      text: [
        table([
          ['mode', p.mode],
          ['allowed commands', list(p.allowCommands)],
          ['denied commands', list(p.denyCommands)],
          ['allowed domains', list(p.allowDomains)],
          ['allowed MCP tools', list(p.allowMcpTools)],
        ]),
        '',
        grants.length ? `Allowed for this session:\n${grants.map((g) => `  ${g}`).join('\n')}` : 'Nothing allowed for this session yet.',
      ].join('\n'),
    });
  }

  #status(print: (b: OutputBlock) => void): void {
    const run = this.#run;
    const { base } = run;
    const s = this.#session;
    const mcp = run.mcp?.statuses();
    const rows: string[][] = [
      ['workspace', `${base.root}${base.trusted ? '' : ' (not trusted)'}`],
      ['project', [...run.project.frameworks, ...run.project.styling, run.project.packageManager ?? ''].filter(Boolean).join(' · ') || 'no framework detected'],
      ['session', s ? `${sessionLabel(s)} · ${s.mode} · ${s.status}` : 'none (the next request starts one)'],
      ['mode', `${this.#mode}${this.#mode === 'auto' ? ` → ${this.#effectiveMode()}` : ''}`],
      ['renderer', run.browserInfo ? run.browserInfo.executablePath : `none: ${run.browserProblem ?? 'not set up'}`],
      ['permissions', run.permissions.policy.mode],
      ['mcp', mcp ? `${mcp.filter((x) => x.state === 'connected').length}/${mcp.length} connected` : Object.keys(base.config.mcp.servers).length ? 'not connected yet' : 'none configured'],
      ['usage', `${this.#tokens.toLocaleString('en-US')} tokens${this.#priced ? ` · $${this.#cost.toFixed(3)}` : ''} in this interface`],
    ];
    print({ kind: 'text', text: `${table(rows.map(([k, v]) => [base.out.dim(k!), v!]))}\n\n${rolesText(base.out, run.roles)}` });
  }

  async #compact(turn: Turn): Promise<void> {
    const run = this.#run;
    const session = this.#session;
    if (!session) throw new ZestError('usage', 'There is no session to compact yet.');
    if (session.mode !== 'agent') throw new ZestError('usage', 'Only agent sessions keep a conversation to compact; pipeline sessions start each generation afresh.');
    const model = run.roles.orchestration;
    if (!model) throw new ZestError('credentials_missing', 'Compacting needs the orchestration model, and none is available.');
    const system = typeof session.projectContext?.systemPrompt === 'string' ? session.projectContext.systemPrompt : '';
    const messages = run.store.loadContext(session.id);
    if (messages.length < 2) {
      turn.print({ kind: 'notice', level: 'info', text: 'The context is already small; there is nothing to compact.' });
      return;
    }
    run.store.acquire(session.id);
    try {
      const manager = new ContextManager({ model, store: run.store, sessionId: session.id, reserveOutputTokens: Math.min(32_000, model.capabilities.maxOutputTokens) });
      turn.print({ kind: 'progress', text: `Summarizing ${messages.length} messages with ${model.model}…` });
      const c = await manager.compact(system, messages, run.engine.specs(), turn.signal);
      run.budget.recordTurn(c.usage);
      turn.emit({ type: 'compacted', epoch: c.epoch, tokensBefore: c.tokensBefore, tokensAfter: c.tokensAfter });
      turn.emit({ type: 'usage', total: run.budget.usage, costUsd: run.budget.costUsd });
    } finally {
      run.store.release(session.id, 'idle');
    }
  }

  #resume(args: string, print: (b: OutputBlock) => void): void {
    const store = this.#run.store;
    if (!args) {
      this.#sessions(print);
      print({ kind: 'notice', level: 'info', text: 'Switch with /resume <id> (a unique prefix is enough).' });
      return;
    }
    const session = store.findSession(args);
    this.#session = session;
    print({ kind: 'notice', level: 'success', text: `Resumed ${sessionLabel(session)} (${session.mode}, ${session.status}).` });
    const transcript = store.loadTranscript(session.id).filter((m) => m.kind === 'message');
    const lastUser = [...transcript].reverse().find((m) => m.role === 'user' && textOf(m).trim());
    const lastAssistant = [...transcript].reverse().find((m) => m.role === 'assistant' && textOf(m).trim());
    const clip = (t: string): string => (t.length > 800 ? `${t.slice(0, 800)}…` : t);
    if (lastUser) print({ kind: 'markdown', text: `**Last request**\n\n${clip(textOf(lastUser).trim())}` });
    if (lastAssistant) print({ kind: 'markdown', text: `**Last answer**\n\n${clip(textOf(lastAssistant).trim())}` });
    if (session.status === 'interrupted' && session.mode === 'agent') {
      print({ kind: 'notice', level: 'warning', text: 'Its last run was interrupted.', hint: `Type a request to continue, for example: ${RECOVERY_PROMPT.split(':')[0]}.` });
    }
  }

  #sessions(print: (b: OutputBlock) => void): void {
    const { store, base } = this.#run;
    const sessions = store.listSessions({ limit: 20 });
    if (sessions.length === 0) {
      print({ kind: 'notice', level: 'info', text: 'No sessions in this workspace yet.' });
      return;
    }
    const s = base.out;
    const when = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
    print({
      kind: 'text',
      text: table([
        ['', s.dim('ID'), s.dim('UPDATED'), s.dim('MODE'), s.dim('STATUS'), s.dim('TITLE')],
        ...sessions.map((x) => [x.id === this.#session?.id ? s.green('›') : ' ', x.id, when(x.updatedAt), x.mode, x.status, x.title ?? s.dim('(untitled)')]),
      ]),
    });
  }

  async completePath(prefix: string): Promise<string[]> {
    const root = this.#run.base.root;
    const typed = prefix.replace(/\\/g, '/');
    const slash = typed.lastIndexOf('/');
    const dirPart = slash >= 0 ? typed.slice(0, slash + 1) : '';
    const namePart = typed.slice(slash + 1).toLowerCase();
    const dir = path.resolve(this.#run.base.cwd, dirPart || '.');
    const rel = path.relative(root, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const showHidden = namePart.startsWith('.');
    return entries
      .filter((e) => e.name.toLowerCase().startsWith(namePart) && (showHidden || !e.name.startsWith('.')) && !SKIP_DIRS.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 50)
      .map((e) => `${dirPart}${e.name}${e.isDirectory() ? '/' : ''}`);
  }

  history = {
    load: async (): Promise<string[]> => {
      let raw: string;
      try {
        raw = await readFile(this.#historyFile, 'utf8');
      } catch {
        return [];
      }
      const root = this.#run.base.root;
      const out: string[] = [];
      for (const line of raw.split('\n')) {
        try {
          const e = JSON.parse(line) as { root?: unknown; text?: unknown };
          if (e.root === root && typeof e.text === 'string') out.push(e.text);
        } catch {
          // A torn line: skipped.
        }
      }
      return out.slice(-HISTORY_MAX);
    },
    add: async (entry: string): Promise<void> => {
      await mkdir(path.dirname(this.#historyFile), { recursive: true });
      const line = `${JSON.stringify({ root: this.#run.base.root, text: redactor.redact(entry), at: new Date().toISOString() })}\n`;
      await appendFile(this.#historyFile, line, { encoding: 'utf8', mode: 0o600 });
      // Keep the file bounded: past ~2 MB, keep the newest 2000 entries (of all workspaces).
      const size = (await stat(this.#historyFile)).size;
      if (size > 2_000_000) {
        const lines = (await readFile(this.#historyFile, 'utf8')).split('\n').filter(Boolean);
        await writeFile(this.#historyFile, `${lines.slice(-2000).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      }
    },
  };

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#run.dispose();
  }
}

/** Bare `zest` in a terminal: the interactive interface, until /exit, Ctrl+D or two Ctrl+C. */
export async function startInteractive(io: CliIO, globals: GlobalOptions): Promise<CommandResult> {
  const base = await loadBase(io, globals);
  try {
    const controller = await InteractiveController.open(base);
    // SIGTERM (and a SIGINT sent from outside; in raw mode Ctrl+C is a key) closes the interface cleanly.
    const closing = new AbortController();
    const off = io.onInterrupt(() => closing.abort());
    try {
      await runTui(controller, {
        stdin: io.stdin as NodeJS.ReadStream,
        stdout: io.stdout as NodeJS.WriteStream,
        stderr: io.stderr as NodeJS.WriteStream,
        color: globals.color !== false && io.stdoutTerminal.colorLevel > 0,
        unicode: io.stdoutTerminal.unicode,
        reducedMotion: base.config.ui.reducedMotion,
        showReasoning: base.config.ui.showReasoning,
        closeSignal: closing.signal,
      });
    } finally {
      off();
      await controller.close();
    }
    return {};
  } finally {
    base.logger.close();
  }
}

