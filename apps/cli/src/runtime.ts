import path from 'node:path';
import { BudgetTracker, type EventSink } from '@zest/agent';
import { ERROR_CODES, ZestError, newId, resolveShell, toZestError, type ErrorCode, type ShellInfo } from '@zest/core';
import { McpHub, type McpServerStatus } from '@zest/mcp';
import { PermissionManager, refuseAll, type GrantScope, type Prompter } from '@zest/permissions';
import { BrowserManager, PreviewManager, resolveBrowser, type NamedViewport, type ResolvedBrowser } from '@zest/renderer';
import { SessionStore } from '@zest/sessions';
import type { DesignGenerator } from '@zest/providers';
import { ToolEngine, browserTools, generateDesignTool, workspaceTools, type AnyTool, type DesignServices, type RendererServices, type ToolContext, type ToolExecution } from '@zest/tools';
import { BackupStore, WorkspaceBoundary, initWorkspace, inspectProject, zestLayout, type ProjectInfo, type ZestLayout } from '@zest/workspace';
import type { BaseContext } from './context.js';
import { NON_INTERACTIVE_HINT, terminalPrompter } from './prompter.js';
import { CONNECT_A_MODEL, credentialEnvNames, resolveRoles, type ResolvedRoles } from './roles.js';
import { CLIENT_INFO } from './version.js';

/** Configured viewport presets, in configuration order (the first is the default). */
export function namedViewports(base: BaseContext): NamedViewport[] {
  return Object.entries(base.config.renderer.viewports).map(([name, v]) => ({ name, ...v }));
}

export function sessionDbPath(root: string): string {
  return path.join(zestLayout(root).sessions, 'zest.db');
}

/** Opens the workspace's session database (creating .zest/ the first time, with its .gitignore). */
export async function openStore(root: string): Promise<SessionStore> {
  await initWorkspace(root, { instructions: false });
  const store = SessionStore.open(sessionDbPath(root));
  store.recover();
  return store;
}

export interface RunOptions {
  /**
   * The browser services (preview, render, evaluate). "preview": previews
   * only; they are set up even when no browser is installed.
   */
  browser: boolean | 'preview';
  /** Offer generate_design to the agent when a design model is configured. */
  designTool?: boolean;
  /** Who answers permission prompts, instead of the terminal (`zest mcp serve` asks its client). */
  prompter?: { prompter: Prompter; hint?: string | (() => string | undefined) };
  /** More tools, built from the resolved roles (the MCP server's page tools). */
  extraTools?: (roles: ResolvedRoles, budget: () => BudgetTracker) => AnyTool[];
  /** Cancel on Ctrl+C / SIGTERM (default). The interactive interface handles keys itself. */
  interrupts?: boolean;
}

/** Everything one run uses, built once by the composition root and torn down by `dispose`. */
export interface Run {
  base: BaseContext;
  runId: string;
  workspace: WorkspaceBoundary;
  layout: ZestLayout;
  project: ProjectInfo;
  /** The model roles; the interactive interface may switch the orchestration model (budgets started after that use its pricing). */
  roles: ResolvedRoles;
  store: SessionStore;
  permissions: PermissionManager;
  backups: BackupStore;
  shell: ShellInfo;
  viewports: NamedViewport[];
  /** Absent when no browser could be found; `browserProblem` says why. */
  renderer?: RendererServices;
  browserProblem?: string;
  /** The browser that renders pages, when one was found. */
  browserInfo?: ResolvedBrowser;
  /** This run's budgets (iterations, tool calls, generations, time, tokens, cost). */
  readonly budget: BudgetTracker;
  /** Starts fresh budgets: the interactive interface gives each request its own. */
  resetBudget(): void;
  engine: ToolEngine;
  /**
   * The interactive interface, while it runs a request: events go to it
   * instead of the stderr reporter, and its signal cancels the request.
   */
  frontEnd?: { emit: EventSink; signal: AbortSignal };
  /** The configured MCP servers, once `connectMcp` ran and there are any. */
  readonly mcp: McpHub | undefined;
  /**
   * Connects the enabled MCP servers (once) and adds their tools to the engine,
   * each call permission-checked as an external tool. Agent runs call it;
   * the pipeline and the page commands never start MCP servers.
   */
  connectMcp(): Promise<McpServerStatus[]>;
  /** Aborted by Ctrl+C (SIGINT) or SIGTERM. */
  signal: AbortSignal;
  /** Allows exactly this scope for the run, for something the user asked for on the command line. */
  grant(scope: GrantScope): void;
  /** Runs one tool through the engine (validation, permissions, timeout) and throws its error when it fails. */
  tool<T>(name: string, input: unknown): Promise<T>;
  /** Stops every preview and its process tree, closes the browser and the session database. Safe to call twice. */
  dispose(): Promise<void>;
}

/**
 * The composition root (the top layer): configuration → providers →
 * workspace → permissions → sessions → renderer → tools → budget. Commands
 * differ only in what they do with it.
 */
export async function openRun(base: BaseContext, options: RunOptions): Promise<Run> {
  const { ctx, config } = base;
  const runId = newId('run');
  const disposers: Array<() => Promise<void> | void> = [];
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    for (const d of disposers.reverse()) {
      try {
        await d();
      } catch (error) {
        base.logger.warn('dispose failed', { error: toZestError(error).message });
      }
    }
  };

  try {
    const controller = new AbortController();
    if (options.interrupts !== false) {
      let interrupts = 0;
      const off = base.io.onInterrupt(() => {
        interrupts++;
        if (interrupts === 1) {
          base.warn('Cancelling… (press Ctrl+C again to quit at once)');
          controller.abort(new ZestError('cancelled', 'Cancelled by the user.'));
        } else {
          base.io.forceExit(130);
        }
      });
      disposers.push(off);
    }

    const workspace = await WorkspaceBoundary.open(base.root, { platform: ctx.platform, homedir: ctx.homedir });
    const layout = zestLayout(base.root);
    const store = await openStore(base.root);
    disposers.push(() => store.close());
    const project = await inspectProject(base.root);
    let roles = await resolveRoles(base);
    const shell = resolveShell(ctx, config.shell);
    const backups = new BackupStore(layout.cache, runId);

    const permissions = new PermissionManager({
      policy: config.permissions,
      caseInsensitivePaths: ctx.platform === 'win32' || ctx.platform === 'darwin',
      ...(options.prompter
        ? { prompter: options.prompter.prompter, ...(options.prompter.hint ? { nonInteractiveHint: options.prompter.hint } : {}) }
        : base.interactive
          ? { prompter: terminalPrompter(base.io, base.err) }
          : { prompter: refuseAll, nonInteractiveHint: NON_INTERACTIVE_HINT }),
    });

    const viewports = namedViewports(base);
    let renderer: RendererServices | undefined;
    let browserProblem: string | undefined;
    let browserInfo: ResolvedBrowser | undefined;
    if (options.browser) {
      try {
        const resolved = await resolveBrowser({ ctx, ...(config.renderer.executablePath ? { configured: config.renderer.executablePath } : {}) });
        browserInfo = resolved;
        const browser = new BrowserManager({
          ctx,
          executablePath: resolved.executablePath,
          headless: config.renderer.headless,
          navigationTimeoutMs: config.renderer.navigationTimeoutMs,
        });
        const previews = new PreviewManager();
        // Stop previews first (their process trees), then the browser.
        disposers.push(() => browser.close());
        disposers.push(() => previews.stopAll());
        renderer = {
          browser,
          previews,
          screenshotDir: path.join(layout.screenshots, runId),
          viewports,
          preview: {
            ...(config.preview.command ? { command: config.preview.command } : {}),
            ...(config.preview.url ? { url: config.preview.url } : {}),
            startTimeoutMs: config.preview.startTimeoutMs,
          },
        };
      } catch (error) {
        const z = toZestError(error);
        browserProblem = z.hint ? `${z.message} ${z.hint}` : z.message;
        if (options.browser === 'preview') {
          // Previews need no browser; the manager stays unlaunched and says why if anything asks for a page.
          const browser = new BrowserManager({ ctx, ...(config.renderer.executablePath ? { executablePath: config.renderer.executablePath } : {}) });
          const previews = new PreviewManager();
          disposers.push(() => previews.stopAll());
          renderer = {
            browser,
            previews,
            screenshotDir: path.join(layout.screenshots, runId),
            viewports,
            preview: {
              ...(config.preview.command ? { command: config.preview.command } : {}),
              ...(config.preview.url ? { url: config.preview.url } : {}),
              startTimeoutMs: config.preview.startTimeoutMs,
            },
          };
        }
      }
    }

    const newBudget = (): BudgetTracker => new BudgetTracker(
      {
        maxIterations: config.budgets.maxIterations,
        maxToolCalls: config.budgets.maxToolCalls,
        maxDesignGenerations: config.budgets.maxDesignGenerations,
        maxDurationMs: config.budgets.maxDurationMs,
        ...(config.budgets.maxTokens !== undefined ? { maxTokens: config.budgets.maxTokens } : {}),
        ...(config.budgets.maxCostUsd !== undefined ? { maxCostUsd: config.budgets.maxCostUsd } : {}),
      },
      // Through the variable: the interactive interface can switch the orchestration model.
      { pricing: roles.pricing },
    );
    let budget = newBudget();

    const designServices: DesignServices = {
      // Through the variables: the interactive interface can switch models (an "auto" design role follows
      // the orchestration model), and resetBudget replaces the tracker.
      get generator(): DesignGenerator {
        if (!roles.design) throw new ZestError('unsupported', 'No design model is configured for this run.', { hint: CONNECT_A_MODEL });
        return roles.design;
      },
      takeGeneration: () => budget.takeDesignGeneration(),
      recordUsage: (usage) => budget.recordDesignUsage(usage),
    };
    const toolContext: ToolContext = {
      workspace,
      platform: ctx,
      shell,
      backups,
      scrubEnv: credentialEnvNames(config),
      ...(renderer ? { renderer } : {}),
      ...(options.designTool && roles.design ? { design: designServices } : {}),
    };
    const tools: AnyTool[] = [
      ...workspaceTools(),
      ...(renderer ? browserTools() : []),
      ...(toolContext.design ? [generateDesignTool] : []),
      ...(options.extraTools ? options.extraTools(roles, () => budget) : []),
    ];
    const engine = new ToolEngine(tools, toolContext, permissions);

    let mcp: McpHub | undefined;
    let mcpConnecting: Promise<McpServerStatus[]> | undefined;
    const connectMcp = (): Promise<McpServerStatus[]> => {
      mcpConnecting ??= (async () => {
        if (Object.keys(config.mcp.servers).length === 0) return [];
        const hub = connectableHub(base);
        mcp = hub;
        disposers.push(() => hub.close());
        const statuses = await hub.connect(controller.signal);
        for (const status of statuses) warnMcpStatus(base, status);
        for (const connection of hub.connections) {
          let current = connection.tools.map((t) => t.name);
          for (const tool of connection.tools) engine.register(tool);
          // A server that changes its tool list: the engine follows, from the next model turn.
          connection.onToolsChanged(() => {
            for (const name of current) engine.unregister(name);
            for (const tool of connection.tools) if (!engine.has(tool.name)) engine.register(tool);
            current = connection.tools.map((t) => t.name);
          });
        }
        return statuses;
      })();
      return mcpConnecting;
    };

    const run: Run = {
      base,
      runId,
      workspace,
      layout,
      project,
      get roles() {
        return roles;
      },
      set roles(value: ResolvedRoles) {
        roles = value;
        // A design model that appears later (the run started without one) brings generate_design with it.
        if (options.designTool && value.design && !engine.has(generateDesignTool.name)) {
          toolContext.design = designServices;
          engine.register(generateDesignTool);
        }
      },
      store,
      permissions,
      backups,
      shell,
      viewports,
      ...(renderer ? { renderer } : {}),
      ...(browserProblem ? { browserProblem } : {}),
      ...(browserInfo ? { browserInfo } : {}),
      get budget() {
        return budget;
      },
      resetBudget: () => {
        budget = newBudget();
      },
      engine,
      get mcp() {
        return mcp;
      },
      connectMcp,
      signal: controller.signal,
      grant: (scope) => permissions.grants.add(scope),
      async tool<T>(name: string, input: unknown): Promise<T> {
        const result: ToolExecution = await engine.execute({ id: newId('cli'), name, input }, controller.signal);
        if (result.status !== 'succeeded') {
          const e = result.error ?? { code: 'tool_failed', message: `${name} ${result.status}.` };
          const code: ErrorCode =
            result.status === 'denied' ? 'permission_denied' : result.status === 'cancelled' ? 'cancelled' : (ERROR_CODES as readonly string[]).includes(e.code) ? (e.code as ErrorCode) : 'tool_failed';
          throw new ZestError(code, e.message, e.hint ? { hint: e.hint } : {});
        }
        return result.output as T;
      },
      dispose,
    };
    return run;
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** The configured MCP servers of this workspace, not yet connected. */
export function connectableHub(base: BaseContext): McpHub {
  const { ctx, config } = base;
  return new McpHub(config.mcp.servers, {
    clientInfo: CLIENT_INFO,
    root: base.root,
    env: ctx.env,
    scrubEnv: credentialEnvNames(config),
    caseInsensitiveEnv: ctx.platform === 'win32',
    log: (server, message) => base.logger.info('mcp', { server, message }),
  });
}

function warnMcpStatus(base: BaseContext, status: McpServerStatus): void {
  if (status.state !== 'failed') return;
  base.warn(`The MCP server ${status.name} is unavailable: ${status.error?.split('\n')[0] ?? 'unknown error'}`);
  if (status.hint) base.info(base.err.dim(`  ${status.hint}`));
}

/** Requires the browser services or explains why they are missing. */
export function requireRenderer(run: Run): RendererServices {
  if (run.renderer) return run.renderer;
  throw new ZestError('browser_unavailable', run.browserProblem ?? 'No browser is available.', {
    hint: 'Install Chrome, Edge or Chromium, or set renderer.executablePath (or --browser). `zest doctor` shows what was found.',
  });
}
