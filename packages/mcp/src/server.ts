import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, ElicitResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { newId, redactor } from '@zest/core';
import type { PermissionPrompt, Prompter, UserAnswer } from '@zest/permissions';
import type { ToolEngine, ToolExecution } from '@zest/tools';
import { toMcpContent } from './content.js';

/** MCP tool annotations (hints for the client's UI; the client must not rely on them for safety). */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ZestMcpServerOptions {
  info: { name: string; version: string };
  /** Usage notes the client may show its model. */
  instructions?: string;
  /** Called for every tool call (for the log file). */
  onCall?: (execution: ToolExecution) => void;
}

/** Without elicitation the server cannot ask; this tells the user how to allow without asking. */
export const SERVER_NO_PROMPT_HINT =
  'This MCP client cannot show permission prompts (MCP elicitation). Start the server with `zest mcp serve --permission-mode workspace-auto` to allow work inside the workspace, or add allow rules to the configuration.';

/**
 * Zest as an MCP server: exposes chosen tools of a `ToolEngine`, so every call
 * goes through the same input validation, permission manager, timeout and
 * output limits as the agent's own calls. A permission that would ask is
 * asked through MCP elicitation when the client supports it, and refused
 * with a hint otherwise.
 */
export class ZestMcpServer {
  readonly server: Server;
  #engine: ToolEngine | undefined;
  #exposed = new Map<string, ToolAnnotations>();
  readonly #onCall: ((execution: ToolExecution) => void) | undefined;

  constructor(options: ZestMcpServerOptions) {
    this.server = new Server(options.info, {
      capabilities: { tools: { listChanged: false } },
      ...(options.instructions ? { instructions: options.instructions } : {}),
    });
    this.#onCall = options.onCall;

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const engine = this.#engine;
      if (!engine) return { tools: [] };
      const specs = engine.specs((name) => this.#exposed.has(name));
      return {
        tools: specs.map((s) => {
          const annotations = this.#exposed.get(s.name) ?? {};
          return {
            name: s.name,
            ...(annotations.title ? { title: annotations.title } : {}),
            description: s.description,
            inputSchema: { ...s.inputSchema, type: 'object' as const },
            annotations: { readOnlyHint: engine.isReadOnly(s.name), ...annotations },
          };
        }),
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const engine = this.#engine;
      const name = request.params.name;
      if (!engine || !this.#exposed.has(name)) {
        return { content: [{ type: 'text' as const, text: `There is no tool named "${name}".` }], isError: true };
      }
      const token = request.params._meta?.progressToken;
      let step = 0;
      const progress = (message: string): void => {
        if (token === undefined) return;
        void extra
          .sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++step, message: redactor.redact(message) } })
          .catch(() => {});
      };
      const execution = await engine.execute({ id: newId('call'), name, input: request.params.arguments ?? {} }, extra.signal, progress);
      this.#onCall?.(execution);
      return {
        content: toMcpContent(execution.modelContent) as Array<{ type: 'text'; text: string }>,
        ...(execution.status === 'succeeded' ? {} : { isError: true }),
      };
    });
  }

  /** Serves these tools of the engine (by name), with optional annotations. */
  expose(engine: ToolEngine, tools: Readonly<Record<string, ToolAnnotations>>): void {
    this.#engine = engine;
    this.#exposed = new Map(Object.entries(tools).filter(([name]) => engine.has(name)));
  }

  get toolNames(): string[] {
    return [...this.#exposed.keys()];
  }

  /** True once a client that supports form elicitation has connected. */
  get canPrompt(): boolean {
    const e = this.server.getClientCapabilities()?.elicitation as { form?: unknown; url?: unknown } | undefined;
    // A 2025-06-18 client declares `elicitation: {}`, which means form mode.
    return e !== undefined && (e.form !== undefined || e.url === undefined);
  }

  /** A `Prompter` that asks through the client (MCP elicitation), or refuses when the client cannot ask. */
  readonly prompter: Prompter = async (prompt: PermissionPrompt, signal?: AbortSignal): Promise<UserAnswer> => {
    if (!this.canPrompt) return 'deny';
    const choices = [
      { const: 'allow_once', title: 'Allow once' },
      ...(prompt.grant ? [{ const: 'allow_session', title: 'Allow for the rest of this server session' }] : []),
      { const: 'deny', title: 'Deny' },
    ];
    try {
      const result = await this.server.request(
        {
          method: 'elicitation/create',
          params: {
            message: redactor.redact(`Zest asks for permission: ${prompt.check.summary}\n${prompt.reason}`),
            requestedSchema: {
              type: 'object',
              properties: { decision: { type: 'string', title: 'Decision', oneOf: choices } },
              required: ['decision'],
            },
          },
        },
        ElicitResultSchema,
        signal ? { signal } : {},
      );
      if (result.action !== 'accept') return 'deny';
      const decision = (result.content as { decision?: unknown } | undefined)?.decision;
      if (decision === 'allow_once') return 'allow_once';
      if (decision === 'allow_session' && prompt.grant) return 'allow_session';
      return 'deny';
    } catch {
      // A client that fails the request has not said yes.
      return 'deny';
    }
  };

  /** The hint appended to refusals: only when the client could not have been asked. */
  readonly refusalHint = (): string | undefined => (this.canPrompt ? undefined : SERVER_NO_PROMPT_HINT);

  connect(transport: Transport): Promise<void> {
    return this.server.connect(transport);
  }

  close(): Promise<void> {
    return this.server.close();
  }
}
